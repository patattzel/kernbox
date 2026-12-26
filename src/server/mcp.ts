import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Response } from "express";
import type { AuthenticatedRequest } from "./auth.js";
import type { AppConfig } from "./config.js";
import { isValidDistroId } from "./distro-manager.js";
import type { DomainRouteStore } from "./domains.js";
import { buildWwwAuthenticateHeader, tokenScopeToOAuthScope } from "./mcp-oauth.js";
import { McpTaskStore } from "./mcp-tasks.js";
import type { PublicShareStore } from "./shares.js";
import { parseSshPublicKeys, sanitizeSshPort, setupInstanceSsh } from "./ssh-setup.js";
import type { InstanceStorage } from "./storage.js";
import type { DesktopAction, TokenScope } from "./types.js";
import type { VmManager } from "./vm-manager.js";

export const MCP_LATEST_PROTOCOL_VERSION = "2026-07-28";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26"
] as const;
const MAX_MCP_FILE_READ_BYTES = 512 * 1024; // 512 KiB
const MCP_SESSION_TTL_MS = 60 * 60_000; // 1 hour

type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

const SCOPE_RANK: Record<TokenScope, number> = {
  read: 1,
  exec: 2,
  full: 3
};

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

interface McpToolDef {
  name: string;
  description: string;
  requiredScope: TokenScope;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  taskSupport?: "optional" | "forbidden";
}

const DESTRUCTIVE_TOOLS = new Set([
  "kernbox_delete_instance",
  "kernbox_delete_template",
  "kernbox_restore_snapshot"
]);

const LONG_RUNNING_TOOLS = new Set([
  "kernbox_build_template",
  "kernbox_rebuild_template",
  "kernbox_import_oci_image",
  "kernbox_open_repo",
  "kernbox_setup_ssh",
  "kernbox_exec",
  "kernbox_create_snapshot",
  "kernbox_restore_snapshot",
  "kernbox_start_instance",
  "kernbox_hibernate_instance",
  "kernbox_clone_instance"
]);

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "kernbox_list_instances",
    description: "List all Linux playground instances belonging to the authenticated Kernbox user.",
    requiredScope: "read",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "kernbox_create_instance",
    description:
      "Create a new isolated Linux VM instance from a base distro (Alpine, Debian, BusyBox) or a saved custom/OCI template (ID or name) and optionally boot it immediately.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Instance name (1-48 chars)" },
        distro: { type: "string", enum: ["alpine", "debian", "base"], default: "alpine" },
        template: { type: "string", description: "Optional custom or OCI template ID or unique name (inherits its pre-installed OS/rootfs & defaults)" },
        includeTemplateWork: { type: "boolean", description: "Copy template /work skeleton if bundled (default true)" },
        desktop: { type: "boolean", description: "Enable graphical desktop (default false)" },
        desktopSize: {
          type: "string",
          enum: ["800x600", "1024x640", "1280x720"],
          description: "Graphical /dev/fb0 resolution when desktop is enabled (default 1024x640)"
        },
        desktopBackend: {
          type: "string",
          enum: ["fbdev", "wayland"],
          description: "Desktop backend when desktop is true: 'fbdev' (/dev/fb0 Xorg + Computer-Use) or 'wayland' (wland native multi-window compositor)"
        },
        memoryMiB: { type: "integer", description: "Guest RAM in MiB (default 512 or template default)" },
        cpus: { type: "integer", description: "Number of vCPUs (1-4)" },
        swapMode: {
          type: "string",
          enum: ["off", "zram", "zswap"],
          description: "Guest swap mode: zram (compressed RAM, default), zswap (compressed RAM + /data/swapfile), or off"
        },
        diskSizeGiB: { type: "integer", description: "Sparse ext4 OS overlay disk size in GiB (min 4, e.g. 4, 8, 16, 32)" },
        network: { type: "boolean", description: "Enable SSRF-safe internet access (default true)" },
        sharedMount: {
          type: "string",
          enum: ["off", "ro", "rw"],
          description: "Optional per-user shared folder mounted at /shared across your VMs (off, ro, or rw)"
        },
        allowGuestShare: {
          type: "boolean",
          description: "Allow the in-guest `kernbox share` CLI to publish public /share/ links (default false)"
        },
        keepAlive: { type: "boolean", description: "Disable idle auto-stop/hibernate (default false)" },
        autoStartOnBoot: { type: "boolean", description: "Auto-start after app restart (default false)" },
        autoHibernate: {
          type: "boolean",
          description: "Hibernate to a live RAM checkpoint on idle instead of powering off (enables sub-second scale-from-zero wake)"
        },
        idleTimeoutMinutes: {
          type: "integer",
          minimum: 0,
          maximum: 1440,
          description: "Optional per-instance idle timeout in minutes (0 disables, omit to use server default)"
        },
        wakeOnRequest: {
          type: "boolean",
          description: "Automatically wake this hibernated VM on incoming HTTP/WS/mesh/MCP requests (default true)"
        },
        startupCommand: { type: "string", description: "Optional command run on VM boot" },
        autoStart: { type: "boolean", description: "Start the instance immediately (default true)" }
      }
    }
  },
  {
    name: "kernbox_resize_disk",
    description:
      "Expand a stopped Server-Compute instance's sparse ext4 OS overlay disk (kwdata.img) to a larger size in GiB (grow-only; preserves sparseness).",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["instanceId", "diskSizeGiB"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique instance name (must be stopped)" },
        diskSizeGiB: { type: "integer", description: "New logical OS disk size in GiB (must be larger than current size)" },
        clearSnapshots: {
          type: "boolean",
          description: "Remove existing live VM snapshots captured at the previous disk size (default false)"
        }
      }
    }
  },
  {
    name: "kernbox_start_instance",
    description: "Boot a stopped Linux instance or seamlessly wake a hibernated instance from its RAM checkpoint.",
    requiredScope: "exec",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string" },
        cold: { type: "boolean", description: "Force a cold boot even if a hibernation checkpoint exists (default false)" }
      }
    }
  },
  {
    name: "kernbox_hibernate_instance",
    description:
      "Suspend a running Server-Compute Linux instance to a compressed RAM checkpoint and release 100% of guest RAM (scale-to-zero). Next HTTP, WebSocket, MCP, or terminal request wakes it in ~1s with processes intact.",
    requiredScope: "exec",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: { instanceId: { type: "string" } }
    }
  },
  {
    name: "kernbox_stop_instance",
    description: "Cleanly power off a running Linux instance (persisting OS overlay & /work).",
    requiredScope: "exec",
    annotations: { idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: { instanceId: { type: "string" } }
    }
  },
  {
    name: "kernbox_delete_instance",
    description: "Permanently stop and delete an instance along with its OS overlay and /work files.",
    requiredScope: "full",
    annotations: { destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string" },
        confirm: { type: "boolean", description: "Optional explicit confirmation when client uses MCP Elicitation" }
      }
    }
  },
  {
    name: "kernbox_exec",
    description: "Run a shell command inside a Kernbox Linux instance and return stdout, stderr, and exitCode. Can auto-start stopped VMs.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "command"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID (e.g. devbox-1a2b3c4d) or unique instance name (e.g. devbox)" },
        command: { type: "string", description: "Shell command to execute via /bin/sh -c" },
        cwd: { type: "string", description: "Working directory inside the VM (default /work)" },
        autoStart: { type: "boolean", description: "Automatically start VM if stopped (default true)" },
        timeoutMs: { type: "integer", description: "Timeout in milliseconds (default 30000, max 300000)" }
      }
    }
  },
  {
    name: "kernbox_list_ports",
    description: "Detect active listening TCP ports inside a running Linux instance and return their preview URLs.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique name" }
      }
    }
  },
  {
    name: "kernbox_list_files",
    description: "List files and directories inside an instance's persistent /work folder.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string" },
        path: { type: "string", description: "Relative path inside /work (default root)" }
      }
    }
  },
  {
    name: "kernbox_read_file",
    description: "Read a UTF-8 text file from an instance's persistent /work folder (up to 512 KiB).",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["instanceId", "path"],
      properties: {
        instanceId: { type: "string" },
        path: { type: "string", description: "Relative file path inside /work" }
      }
    }
  },
  {
    name: "kernbox_write_file",
    description: "Create or overwrite a UTF-8 text file inside an instance's persistent /work folder.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "path", "content"],
      properties: {
        instanceId: { type: "string" },
        path: { type: "string", description: "Relative file path inside /work" },
        content: { type: "string", description: "UTF-8 file content" }
      }
    }
  },
  {
    name: "kernbox_create_share",
    description: "Publish a guest loopback HTTP/WebSocket port (127.0.0.1:<port>) via an unguessable public /share/<token>/ URL.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "port"],
      properties: {
        instanceId: { type: "string" },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        label: { type: "string" },
        ttlHours: { type: "number", description: "Optional expiration in hours (omit or 0 for no expiry)" }
      }
    }
  },
  {
    name: "kernbox_list_snapshots",
    description: "List saved live RAM+disk snapshots (checkpoints) for a Server-Compute Linux instance.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string", description: "Instance ID or unique name" }
      }
    }
  },
  {
    name: "kernbox_create_snapshot",
    description: "Capture a live RAM + ext4 disk checkpoint of a running Server-Compute VM so you can instantly roll back later.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string", description: "Instance ID or unique name" },
        name: { type: "string", description: "Human-readable checkpoint label (e.g. before-refactor)" },
        stopAfter: { type: "boolean", description: "Stop/suspend the VM immediately after committing the snapshot (default false)" }
      }
    }
  },
  {
    name: "kernbox_restore_snapshot",
    description: "Instantly roll back and resume a Server-Compute VM to a previously saved RAM + disk checkpoint.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "snapshotId"],
      properties: {
        instanceId: { type: "string", description: "Instance ID or unique name" },
        snapshotId: { type: "string", description: "Snapshot ID returned by kernbox_create_snapshot or kernbox_list_snapshots" }
      }
    }
  },
  {
    name: "kernbox_delete_snapshot",
    description: "Delete a saved VM snapshot to reclaim disk space.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "snapshotId"],
      properties: {
        instanceId: { type: "string" },
        snapshotId: { type: "string" }
      }
    }
  },
  {
    name: "kernbox_clone_instance",
    description:
      "Clone an existing instance's OS overlay (and optionally /work) into a brand-new isolated instance without copying secrets or VPN credentials.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string", description: "Source instance ID or unique name" },
        name: { type: "string", description: "Name for the cloned instance (e.g. VpSecurity)" },
        includeWork: { type: "boolean", description: "Copy /work files into the clone (default true; set false for clean agent identities)" },
        autoStart: { type: "boolean", description: "Start the cloned instance immediately (default false)" }
      }
    }
  },
  {
    name: "kernbox_list_templates",
    description: "List all reusable custom VM templates / golden images visible to the user (owned + shared).",
    requiredScope: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "kernbox_save_template",
    description:
      "Save an existing instance as a reusable custom VM template / golden image (copies sparse OS overlay and safe defaults; never copies secrets or VPN keys).",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["instanceId", "name"],
      properties: {
        instanceId: { type: "string", description: "Source instance ID or unique name" },
        name: { type: "string", description: "Template name (1-48 chars, e.g. agent-base)" },
        description: { type: "string", description: "Optional short description of installed tools" },
        shared: { type: "boolean", description: "Share template with all users on this Cloudron instance (default false)" },
        includeWork: { type: "boolean", description: "Bundle /work skeleton files into the template (default false)" },
        recipe: { type: "string", description: "Optional setup recipe script to attach for future rebuilds" }
      }
    }
  },
  {
    name: "kernbox_build_template",
    description:
      "Build a brand-new reusable custom VM template / golden image from a declarative shell setup recipe (runs in a temporary VM and saves the resulting sparse ext4 overlay).",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["name", "recipe"],
      properties: {
        name: { type: "string", description: "Template name (1-48 chars, e.g. agent-base)" },
        distro: { type: "string", enum: ["alpine", "debian", "base"], default: "alpine" },
        recipe: { type: "string", description: "Shell setup script run as root inside the temporary build VM" },
        description: { type: "string", description: "Optional description of pre-installed tools" },
        shared: { type: "boolean", description: "Share with all users on this Cloudron instance (default false)" },
        startupCommand: { type: "string", description: "Default startup command for instances launched from this template" },
        memoryMiB: { type: "integer", description: "Default RAM in MiB (default 512)" },
        cpus: { type: "integer", description: "Default vCPUs (1-4)" },
        diskSizeGiB: { type: "integer", description: "Sparse ext4 OS overlay disk size in GiB (min 4, e.g. 4, 8, 16, 32)" },
        wait: { type: "boolean", description: "Wait for build completion before returning (default true)" }
      }
    }
  },
  {
    name: "kernbox_rebuild_template",
    description: "Rebuild an existing owned recipe-based custom template from scratch in a temporary VM.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["templateId"],
      properties: {
        templateId: { type: "string", description: "Owned template ID or unique name" },
        recipe: { type: "string", description: "Optional updated setup recipe script" },
        description: { type: "string", description: "Optional updated description" },
        shared: { type: "boolean", description: "Optional updated shared visibility" },
        startupCommand: { type: "string", description: "Optional updated startup command" },
        diskSizeGiB: { type: "integer", description: "Optional updated sparse ext4 OS overlay disk size in GiB (min 4)" },
        wait: { type: "boolean", description: "Wait for rebuild completion before returning (default true)" }
      }
    }
  },
  {
    name: "kernbox_delete_template",
    description: "Delete a custom template owned by the authenticated user.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["templateId"],
      properties: {
        templateId: { type: "string", description: "Template ID or unique owned template name" }
      }
    }
  },
  {
    name: "kernbox_list_domains",
    description:
      "List custom domain routes mapped to your Server-Compute instances (root-path / without CSP sandbox) plus wildcard preview configuration.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: { type: "string", description: "Optional instance ID or unique name to filter routes" }
      }
    }
  },
  {
    name: "kernbox_create_domain",
    description:
      "Map a Cloudron alias domain (e.g. zeronet.example.com) to a guest TCP port at root / (full HTTP + WebSocket, no CSP sandbox; defaults to private owner-only auth).",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "hostname", "port"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique name" },
        hostname: { type: "string", description: "Cloudron alias domain (e.g. zeronet.example.com)" },
        port: { type: "integer", minimum: 1, maximum: 65535, description: "Guest TCP port on 127.0.0.1" },
        access: { type: "string", enum: ["private", "public"], default: "private" },
        preserveHost: {
          type: "boolean",
          default: false,
          description: "Forward external Host header instead of 127.0.0.1:<port> (leave false for ZeroNetX/dev servers)"
        },
        label: { type: "string", description: "Optional short label" }
      }
    }
  },
  {
    name: "kernbox_delete_domain",
    description: "Remove a custom domain route and immediately disconnect active WebSocket tunnels.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "routeId"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique name" },
        routeId: { type: "string", description: "Domain route ID from kernbox_list_domains" }
      }
    }
  },
  {
    name: "kernbox_screenshot",
    description:
      "Capture a PNG screenshot of a desktop-enabled Server-Compute instance's /dev/fb0 graphical framebuffer. Returns an image/png block plus { instanceId, width, height } metadata.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique instance name" },
        autoStart: { type: "boolean", description: "Automatically start VM if stopped (default false)" }
      }
    }
  },
  {
    name: "kernbox_desktop_input",
    description:
      "Execute a batch of GUI actions (pointer, key, type, scroll, wait; max 24 actions) on a running desktop-enabled Server-Compute instance via Linux evdev and optionally capture a post-action PNG screenshot.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "actions"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique instance name" },
        actions: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          description:
            "Ordered GUI actions: pointer ({ type: 'pointer', action?: 'move'|'click'|'double_click'|'down'|'up'|'drag', x, y, toX?, toY?, button?: 'left'|'right'|'middle' }), key ({ type: 'key', key: 'Enter'|'Ctrl+C'|..., modifiers?: ['ctrl','shift','alt','meta'] }), type ({ type: 'type', text: '...' }), scroll ({ type: 'scroll', x?, y?, clicks?: number, deltaY?: number }), or wait ({ type: 'wait', ms: 100 }).",
          items: { type: "object" }
        },
        observe: {
          type: "boolean",
          default: true,
          description: "Capture and attach a post-action PNG screenshot (default true)"
        },
        settleMs: {
          type: "integer",
          minimum: 0,
          maximum: 5000,
          description: "Optional settle delay in milliseconds before capturing the post-action screenshot (default 60)"
        }
      }
    }
  },
  {
    name: "kernbox_setup_ssh",
    description:
      "Install and configure loopback-only OpenSSH (sshd) with authorized SSH public key(s) inside a VM for SSH-over-WebSocket (VS Code / Cursor Remote-SSH), and return ready-to-use ~/.ssh/config and CLI commands.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["instanceId", "publicKeys"],
      properties: {
        instanceId: { type: "string", description: "Target instance ID or unique instance name" },
        publicKeys: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: { type: "string" },
          description: "One or more OpenSSH public keys (e.g. 'ssh-ed25519 AAAA... user@host')"
        },
        port: { type: "integer", minimum: 1, maximum: 65535, default: 22, description: "Guest loopback sshd port (default 22)" },
        username: { type: "string", enum: ["user", "root"], default: "user", description: "SSH login user (default 'user')" },
        allowRoot: { type: "boolean", default: false, description: "Allow root public-key login in sshd_config" },
        installVsCodeDeps: {
          type: "boolean",
          default: true,
          description: "Install VS Code / Cursor Remote-SSH helper deps (bash, curl, tar, libstdc++/gcompat)"
        },
        persistOnBoot: {
          type: "boolean",
          default: true,
          description: "Append /usr/local/bin/kernbox-sshd-ensure to the VM startupCommand so sshd starts on reboot"
        },
        autoStart: { type: "boolean", default: true, description: "Automatically start VM if stopped (default true)" }
      }
    }
  },
  {
    name: "kernbox_import_oci_image",
    description:
      "Import any linux/arm64 OCI/Docker image from an OCI Distribution v2 registry (Docker Hub, GHCR, Quay, etc.) into a reusable Kernbox template without requiring a Docker daemon.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["image"],
      properties: {
        image: {
          type: "string",
          description: "OCI image reference (e.g. 'python:3.12-alpine', 'node:22-slim', 'ghcr.io/org/app:v1')"
        },
        name: { type: "string", description: "Optional custom template name (defaults to sanitized image name)" },
        description: { type: "string", description: "Optional template description" },
        shared: { type: "boolean", default: false, description: "Share template read-only with other users on this Kernbox instance" },
        startupCommand: { type: "string", description: "Optional startup command override (defaults to OCI ENTRYPOINT/CMD)" },
        memoryMiB: { type: "integer", description: "Default RAM in MiB for instances created from this template" },
        cpus: { type: "integer", description: "Default vCPU count for instances created from this template" },
        diskSizeGiB: { type: "integer", description: "Sparse ext4 overlay disk size in GiB (min 4)" },
        username: { type: "string", description: "Optional registry username for private images" },
        password: { type: "string", description: "Optional registry password or access token for private images" },
        wait: { type: "boolean", default: true, description: "Wait for the OCI import job to finish (default true)" }
      }
    }
  },
  {
    name: "kernbox_open_repo",
    description:
      "Clone any HTTPS Git repository (or github:owner/repo), auto-discover .devcontainer/devcontainer.json (importing/caching its linux/arm64 OCI base image if specified), boot a ready-to-code Server-VM with the repo mounted in /work, inject devcontainer env vars, and run postCreateCommand.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["repoUrl"],
      properties: {
        repoUrl: {
          type: "string",
          description: "HTTPS Git URL (e.g. 'https://github.com/owner/repo') or shorthand 'github:owner/repo'"
        },
        branch: { type: "string", description: "Optional Git branch or tag" },
        token: { type: "string", description: "Optional Git HTTPS access token for private repositories (never stored)" },
        name: { type: "string", description: "Optional workspace instance name override" },
        distro: {
          type: "string",
          enum: ["alpine", "debian", "base"],
          default: "debian",
          description: "Fallback base distro if repo has no devcontainer.json OCI image"
        },
        useDevcontainerImage: {
          type: "boolean",
          default: true,
          description: "Import/reuse devcontainer.json OCI linux/arm64 image when present (default true)"
        },
        runPostCreate: {
          type: "boolean",
          default: true,
          description: "Run devcontainer postCreateCommand in /work after boot (default true)"
        },
        autoHibernate: { type: "boolean", description: "Enable scale-to-zero auto-hibernate on idle" },
        memoryMiB: { type: "integer", description: "Guest RAM in MiB" },
        cpus: { type: "integer", description: "vCPU count (1-4)" },
        diskSizeGiB: { type: "integer", description: "Sparse ext4 overlay disk size in GiB" },
        wait: { type: "boolean", default: true, description: "Wait for workspace provisioning to finish (default true)" }
      }
    }
  }
];

function hasScope(req: AuthenticatedRequest, required: TokenScope): boolean {
  if (req.authKind === "session") return true;
  if (!req.tokenScope) return false;
  return SCOPE_RANK[req.tokenScope] >= SCOPE_RANK[required];
}

function rpcResult(res: Response, id: string | number | null | undefined, result: unknown): void {
  res.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(res: Response, id: string | number | null | undefined, code: number, message: string, data?: unknown): void {
  res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

interface McpSessionState {
  sessionId: string;
  userId: string;
  protocolVersion: string;
  elicitationSupported: boolean;
  lastSeenMs: number;
}

interface McpPromptDef {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required?: boolean }>;
  buildMessages: (args: Record<string, string>) => Array<{ role: "user"; content: { type: "text"; text: string } }>;
}

const MCP_PROMPTS: readonly McpPromptDef[] = [
  {
    name: "provision-sandbox",
    description: "Spin up an isolated Linux sandbox from a distro or template with sensible defaults and verify readiness.",
    arguments: [
      { name: "name", description: "Instance name (e.g. audit-lab)", required: true },
      { name: "stack", description: "Target stack or template (e.g. alpine, debian, rakazo-agent-sandbox, computer-use-desktop)", required: false }
    ],
    buildMessages: (args) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Provision a Kernbox Linux sandbox named "${args.name || "devbox"}"` +
            `${args.stack ? ` for stack "${args.stack}"` : ""}. ` +
            `First check kernbox_list_templates to see if a matching template exists; otherwise call kernbox_create_instance with autoHibernate=true and autoStart=true. ` +
            `Verify it with kernbox_exec ("uname -a && nproc") and report its instance ID, mesh hostname, and available tools.`
        }
      }
    ]
  },
  {
    name: "snapshot-and-experiment",
    description: "Safely capture a live RAM+disk checkpoint before running risky edits or package upgrades, with rollback instructions.",
    arguments: [
      { name: "instanceId", description: "Instance ID or unique name", required: true },
      { name: "goal", description: "What experiment or upgrade you want to run", required: true }
    ],
    buildMessages: (args) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `On Kernbox instance "${args.instanceId || "devbox"}":\n` +
            `1. Capture a live checkpoint via kernbox_create_snapshot named "pre-experiment".\n` +
            `2. Execute the goal: ${args.goal || "run experiment"}.\n` +
            `3. Verify the outcome with kernbox_exec. If anything breaks, restore the "pre-experiment" snapshot via kernbox_restore_snapshot.`
        }
      }
    ]
  },
  {
    name: "computer-use-workflow",
    description: "Observe and interact with a graphical /dev/fb0 Linux desktop VM using screenshots and virtual evdev input.",
    arguments: [
      { name: "instanceId", description: "Desktop-enabled instance ID or name", required: true },
      { name: "task", description: "GUI task to perform on the desktop", required: true }
    ],
    buildMessages: (args) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Automate the following GUI task on Kernbox instance "${args.instanceId || "desktop-box"}": ${args.task || "inspect desktop"}.\n` +
            `1. Call kernbox_screenshot first to inspect the current /dev/fb0 screen.\n` +
            `2. Perform minimal, precise actions with kernbox_desktop_input (observe=true) using pointer, key, scroll, or type actions.\n` +
            `3. Verify completion on the returned post-action screenshot before finishing.`
        }
      }
    ]
  },
  {
    name: "deploy-custom-domain",
    description: "Start a web service inside a VM, auto-detect its listening port, and bind a private or public root-path custom domain.",
    arguments: [
      { name: "instanceId", description: "Instance ID or unique name", required: true },
      { name: "port", description: "Guest loopback TCP port (e.g. 3000 or 43110)", required: true },
      { name: "hostname", description: "Alias hostname configured on the reverse proxy / Cloudron", required: false }
    ],
    buildMessages: (args) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Inspect listening ports on Kernbox instance "${args.instanceId || "webapp"}" via kernbox_list_ports and check available alias domains via kernbox_list_domains. ` +
            `Bind port ${args.port || "3000"}` +
            `${args.hostname ? ` to "${args.hostname}"` : " to an available alias domain"} ` +
            `using kernbox_create_domain (private access by default) and verify the service responds cleanly.`
        }
      }
    ]
  }
];

const STATIC_MCP_RESOURCES = [
  {
    uri: "kernbox://instances",
    name: "Kernbox Instances",
    description: "Live JSON inventory of all Linux playground instances belonging to the authenticated user.",
    mimeType: "application/json"
  },
  {
    uri: "kernbox://templates",
    name: "Kernbox Templates",
    description: "Owned and shared custom golden-image VM templates.",
    mimeType: "application/json"
  },
  {
    uri: "kernbox://domains",
    name: "Kernbox Custom Domains",
    description: "Mapped custom alias domain routes and wildcard preview domain configuration.",
    mimeType: "application/json"
  }
] as const;

const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: "kernbox://instances/{instanceId}",
    name: "Instance Details",
    description: "Detailed metadata, status, hibernation state, and runtime stats for a single instance.",
    mimeType: "application/json"
  },
  {
    uriTemplate: "kernbox://instances/{instanceId}/ports",
    name: "Instance Listening Ports",
    description: "Active listening TCP ports detected inside a running Server-Compute VM with preview URLs.",
    mimeType: "application/json"
  },
  {
    uriTemplate: "kernbox://instances/{instanceId}/snapshots",
    name: "Instance Snapshots",
    description: "Live RAM + disk checkpoints captured for an instance.",
    mimeType: "application/json"
  },
  {
    uriTemplate: "kernbox://instances/{instanceId}/work/{path}",
    name: "Instance /work File",
    description: "Read a file inside the instance's persistent /work workspace (up to 512 KiB).",
    mimeType: "text/plain"
  }
] as const;

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return MCP_LATEST_PROTOCOL_VERSION;
}

function getElicitationRequirement(
  toolName: string,
  args: Record<string, unknown>
): { message: string; actionSummary: string } | null {
  if (toolName === "kernbox_delete_instance") {
    return {
      message: `Permanently delete Kernbox instance "${String(args.instanceId ?? "")}" including its OS overlay and /work files?`,
      actionSummary: "delete_instance"
    };
  }
  if (toolName === "kernbox_delete_template") {
    return {
      message: `Permanently delete custom template "${String(args.templateId ?? "")}"?`,
      actionSummary: "delete_template"
    };
  }
  if (toolName === "kernbox_restore_snapshot") {
    return {
      message: `Restore snapshot "${String(args.snapshotId ?? "")}" on instance "${String(args.instanceId ?? "")}" (discards unsaved RAM/OS disk state since checkpoint)?`,
      actionSummary: "restore_snapshot"
    };
  }
  if (toolName === "kernbox_create_domain" && args.access === "public") {
    return {
      message: `Expose port ${String(args.port ?? "")} of instance "${String(args.instanceId ?? "")}" publicly without authentication on "${String(args.hostname ?? "")}"?`,
      actionSummary: "public_domain_route"
    };
  }
  return null;
}

export interface McpDeps {
  vmManager: VmManager;
  storage: InstanceStorage;
  shares: PublicShareStore;
  domains: DomainRouteStore;
  config: AppConfig;
  appOrigin: string;
  onDomainRemoved?: (hostname: string) => void;
  taskStore?: McpTaskStore;
}

export interface McpServerBundle {
  handlePost: (req: AuthenticatedRequest, res: Response) => Promise<void>;
  deleteSession: (sessionId: string | undefined) => void;
  taskStore: McpTaskStore;
}

export function createMcpServer(deps: McpDeps): McpServerBundle {
  const taskStore = deps.taskStore ?? new McpTaskStore();
  const sessions = new Map<string, McpSessionState>();

  const pruneSessions = (): void => {
    const now = Date.now();
    for (const [sid, s] of sessions) {
      if (now - s.lastSeenMs > MCP_SESSION_TTL_MS) {
        sessions.delete(sid);
      }
    }
  };

  const getSession = (req: AuthenticatedRequest): McpSessionState | null => {
    const rawSid = req.headers["mcp-session-id"];
    if (typeof rawSid !== "string" || !rawSid.trim()) return null;
    const s = sessions.get(rawSid.trim());
    if (!s || s.userId !== req.user?.id) return null;
    s.lastSeenMs = Date.now();
    return s;
  };

  const handlePost = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    pruneSessions();
    const body = req.body as JsonRpcRequest | undefined;
    if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      rpcError(res, null, -32600, "Invalid JSON-RPC 2.0 request");
      return;
    }

    const { id, method, params = {} } = body;
    const session = getSession(req);
    const headerProtocol =
      typeof req.headers["mcp-protocol-version"] === "string" ? req.headers["mcp-protocol-version"].trim() : "";
    const activeVersion =
      session?.protocolVersion ||
      ((SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(headerProtocol)
        ? headerProtocol
        : MCP_LATEST_PROTOCOL_VERSION);

    res.setHeader("MCP-Protocol-Version", activeVersion);

    // Notifications (no id) get 202 Accepted
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      res.status(202).end();
      return;
    }

    if (method === "ping") {
      rpcResult(res, id, {});
      return;
    }

    if (method === "initialize") {
      const negotiated = negotiateProtocolVersion(params.protocolVersion);
      const clientCaps =
        params.capabilities && typeof params.capabilities === "object"
          ? (params.capabilities as Record<string, unknown>)
          : {};
      const elicitationSupported = Boolean(clientCaps.elicitation);
      const sessionId = `mcp_${crypto.randomBytes(16).toString("hex")}`;
      sessions.set(sessionId, {
        sessionId,
        userId: req.user!.id,
        protocolVersion: negotiated,
        elicitationSupported,
        lastSeenMs: Date.now()
      });

      res.setHeader("MCP-Protocol-Version", negotiated);
      res.setHeader("Mcp-Session-Id", sessionId);

      rpcResult(res, id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
          tasks: {
            list: {},
            cancel: {},
            requests: {
              tools: { call: {} }
            }
          }
        },
        serverInfo: {
          name: "kernbox",
          version: "0.20.8"
        },
        instructions:
          "Kernbox provides isolated personal Linux 7.x sandboxes (Alpine/Debian/BusyBox + imported linux/arm64 OCI images) with SSH-over-WebSocket (VS Code/Cursor Remote-SSH), Scale-to-Zero Auto-Hibernate, Computer-Use (/dev/fb0 screenshots + evdev input), Wayland (wland) multi-window desktops, MCP Tasks, Resources, Prompts, and Custom Domains. Use kernbox_list_instances, kernbox_import_oci_image, or kernbox_create_instance, then kernbox_exec, kernbox_setup_ssh, kernbox_hibernate_instance, kernbox_screenshot, kernbox_desktop_input, kernbox_list_ports, kernbox_create_domain, kernbox_build_template, and kernbox_read_file/kernbox_write_file."
      });
      return;
    }

    if (method === "tools/list") {
      const visibleTools = MCP_TOOLS.filter((t) => hasScope(req, t.requiredScope)).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
        ...(LONG_RUNNING_TOOLS.has(t.name) ? { execution: { taskSupport: "optional" } } : {})
      }));
      rpcResult(res, id, { tools: visibleTools });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const def = MCP_TOOLS.find((t) => t.name === toolName);
      if (!def) {
        rpcError(res, id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      if (!hasScope(req, def.requiredScope)) {
        res.setHeader(
          "WWW-Authenticate",
          buildWwwAuthenticateHeader(deps.appOrigin, {
            error: "insufficient_scope",
            scope: tokenScopeToOAuthScope(def.requiredScope),
            errorDescription: `'${toolName}' requires '${def.requiredScope}' scope`
          })
        );
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: `Insufficient API token scope: '${toolName}' requires '${def.requiredScope}' scope.` }]
        });
        return;
      }

      // Stateless MCP 2026 Elicitation (progressive enhancement when client advertises capabilities.elicitation)
      const elicitationReq = session?.elicitationSupported ? getElicitationRequirement(toolName, args) : null;
      if (elicitationReq) {
        const metaObj = params._meta && typeof params._meta === "object" ? (params._meta as Record<string, unknown>) : {};
        const elicitResp =
          metaObj.elicitationResponse && typeof metaObj.elicitationResponse === "object"
            ? (metaObj.elicitationResponse as { action?: string; content?: Record<string, unknown> })
            : null;
        if (elicitResp?.action === "decline" || elicitResp?.action === "cancel") {
          rpcResult(res, id, {
            isError: true,
            content: [{ type: "text", text: `Action '${toolName}' cancelled by user.` }]
          });
          return;
        }
        const confirmed =
          args.confirm === true ||
          (elicitResp?.action === "accept" && elicitResp.content?.confirm === true);
        if (!confirmed) {
          rpcResult(res, id, {
            inputRequired: {
              kind: "elicitation",
              mode: "form",
              message: elicitationReq.message,
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: {
                    type: "boolean",
                    title: "Confirm action",
                    description: `Confirm executing ${toolName}`,
                    default: false
                  }
                },
                required: ["confirm"]
              }
            },
            content: [
              {
                type: "text",
                text: `Confirmation required: ${elicitationReq.message} Retry with confirm=true or elicitationResponse={action:"accept",content:{confirm:true}}.`
              }
            ]
          });
          return;
        }
      }

      const userId = req.user!.id;

      // MCP 2026 Async Tasks augmentation (`params.task`)
      const taskParam = params.task && typeof params.task === "object" ? (params.task as { ttl?: number }) : null;
      if (taskParam) {
        const taskMeta = taskStore.createTask(
          userId,
          toolName,
          async ({ signal }) => {
            signal.throwIfAborted();
            const resultOut = await executeMcpTool(toolName, args, userId, req, deps);
            return {
              content: typeof resultOut === "string" ? [{ type: "text", text: resultOut }] : resultOut
            };
          },
          { ttl: taskParam.ttl, initialMessage: `Executing ${toolName}` }
        );
        if (!taskMeta) {
          rpcError(res, id, -32000, "Too many active tasks. Wait for an operation to finish before retrying.");
          return;
        }
        rpcResult(res, id, { task: taskMeta });
        return;
      }

      try {
        const resultOut = await executeMcpTool(toolName, args, userId, req, deps);
        rpcResult(res, id, {
          content: typeof resultOut === "string" ? [{ type: "text", text: resultOut }] : resultOut
        });
      } catch (err) {
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }]
        });
      }
      return;
    }

    // --- MCP Tasks (2026) ---
    if (method === "tasks/get") {
      const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
      const task = taskId ? taskStore.getTask(req.user!.id, taskId) : null;
      if (!task) {
        rpcError(res, id, -32602, `Task not found: ${taskId}`);
        return;
      }
      rpcResult(res, id, task);
      return;
    }

    if (method === "tasks/list") {
      const cursor = typeof params.cursor === "string" ? params.cursor : undefined;
      rpcResult(res, id, taskStore.listTasks(req.user!.id, cursor));
      return;
    }

    if (method === "tasks/cancel") {
      const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
      const task = taskId ? taskStore.cancelTask(req.user!.id, taskId) : null;
      if (!task) {
        rpcError(res, id, -32602, `Task not found: ${taskId}`);
        return;
      }
      rpcResult(res, id, task);
      return;
    }

    if (method === "tasks/result") {
      const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
      const out = taskId ? await taskStore.getTaskResult(req.user!.id, taskId, 30_000) : { found: false as const };
      if (!out.found) {
        rpcError(res, id, -32602, `Task not found: ${taskId}`);
        return;
      }
      if (out.status === "failed" && out.error) {
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: out.error.message }],
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        });
        return;
      }
      if (out.status === "cancelled") {
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: out.task.statusMessage || "Result delivery cancelled" }],
          _meta: { "io.modelcontextprotocol/related-task": { taskId } }
        });
        return;
      }
      if (out.status !== "completed") {
        rpcError(res, id, -32002, `Task ${taskId} is still ${out.status}`, { task: out.task });
        return;
      }
      const resObj =
        out.result && typeof out.result === "object"
          ? { ...(out.result as Record<string, unknown>), _meta: { "io.modelcontextprotocol/related-task": { taskId } } }
          : { content: [{ type: "text", text: String(out.result ?? "") }] };
      rpcResult(res, id, resObj);
      return;
    }

    // --- MCP Resources ---
    if (method === "resources/list") {
      if (!hasScope(req, "read")) {
        rpcResult(res, id, { resources: [] });
        return;
      }
      const instances = await deps.vmManager.listViews(req.user!.id);
      const dynamicResources = instances.map((inst) => ({
        uri: `kernbox://instances/${inst.id}`,
        name: inst.name,
        description: `${inst.distro} (${inst.status}, ${inst.cpus} vCPU, ${inst.memoryMiB} MiB)`,
        mimeType: "application/json"
      }));
      rpcResult(res, id, { resources: [...STATIC_MCP_RESOURCES, ...dynamicResources] });
      return;
    }

    if (method === "resources/templates/list") {
      if (!hasScope(req, "read")) {
        rpcResult(res, id, { resourceTemplates: [] });
        return;
      }
      rpcResult(res, id, { resourceTemplates: [...MCP_RESOURCE_TEMPLATES] });
      return;
    }

    if (method === "resources/read") {
      if (!hasScope(req, "read")) {
        rpcError(res, id, -32602, "Insufficient API token scope: reading resources requires 'read' scope");
        return;
      }
      const uri = typeof params.uri === "string" ? params.uri.trim() : "";
      try {
        const contents = await readMcpResource(uri, req.user!.id, req, deps);
        rpcResult(res, id, { contents });
      } catch (err) {
        rpcError(res, id, -32002, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // --- MCP Prompts ---
    if (method === "prompts/list") {
      rpcResult(res, id, {
        prompts: MCP_PROMPTS.map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments
        }))
      });
      return;
    }

    if (method === "prompts/get") {
      const promptName = typeof params.name === "string" ? params.name.trim() : "";
      const promptDef = MCP_PROMPTS.find((p) => p.name === promptName);
      if (!promptDef) {
        rpcError(res, id, -32602, `Unknown prompt: ${promptName}`);
        return;
      }
      const rawArgs =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      const strArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        if (typeof v === "string") strArgs[k] = v;
      }
      rpcResult(res, id, {
        description: promptDef.description,
        messages: promptDef.buildMessages(strArgs)
      });
      return;
    }

    rpcError(res, id, -32601, `Method not found: ${method}`);
  };

  const deleteSession = (sessionId: string | undefined): void => {
    if (sessionId && sessionId.trim()) {
      sessions.delete(sessionId.trim());
    }
  };

  return { handlePost, deleteSession, taskStore };
}

export function createMcpHandler(deps: McpDeps) {
  return createMcpServer(deps).handlePost;
}

async function readMcpResource(
  uri: string,
  userId: string,
  req: AuthenticatedRequest,
  deps: McpDeps
): Promise<Array<{ uri: string; mimeType: string; text?: string; blob?: string }>> {
  const { vmManager, storage, domains, config } = deps;
  if (!uri.startsWith("kernbox://")) {
    throw new Error(`Unsupported resource URI: ${uri}`);
  }
  const rest = uri.slice("kernbox://".length);

  if (rest === "instances") {
    const instances = await vmManager.listViews(userId);
    return [{ uri, mimeType: "application/json", text: JSON.stringify({ instances }, null, 2) }];
  }
  if (rest === "templates") {
    const templates = await vmManager.listTemplates(userId);
    return [{ uri, mimeType: "application/json", text: JSON.stringify({ templates }, null, 2) }];
  }
  if (rest === "domains") {
    const list = domains.listForUser(userId);
    const proto = deps.appOrigin.startsWith("https://") ? "https" : "http";
    return [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            domains: list.map((d) => ({ ...d, url: `${proto}://${d.hostname}/` })),
            previewWildcardDomain: config.previewWildcardDomain,
            cloudronAliasDomains: config.cloudronAliasDomains
          },
          null,
          2
        )
      }
    ];
  }

  const instMatch = /^instances\/([^/]+)(?:\/(.*))?$/.exec(rest);
  if (!instMatch) {
    throw new Error(`Resource not found: ${uri}`);
  }
  const instanceRef = decodeURIComponent(instMatch[1]);
  const sub = instMatch[2] || "";
  const meta = await storage.resolveInstanceMeta(userId, instanceRef);
  if (!meta) {
    throw new Error(`Instance not found: ${instanceRef}`);
  }

  if (!sub) {
    const view = await vmManager.getView(userId, meta.id);
    return [{ uri, mimeType: "application/json", text: JSON.stringify(view, null, 2) }];
  }
  if (sub === "ports") {
    const ports = await vmManager.listListeningPorts(userId, meta.id, { fresh: true });
    const origin = (req.headers.host ? `${req.protocol}://${req.headers.host}` : deps.appOrigin).replace(/\/+$/, "");
    return [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            instanceId: meta.id,
            ports,
            previews: ports.map((port) => `${origin}/preview/${encodeURIComponent(meta.id)}/${port}/`)
          },
          null,
          2
        )
      }
    ];
  }
  if (sub === "snapshots") {
    const snapshots = await vmManager.listSnapshots(userId, meta.id);
    return [{ uri, mimeType: "application/json", text: JSON.stringify({ instanceId: meta.id, snapshots }, null, 2) }];
  }
  if (sub.startsWith("work/")) {
    const relPath = decodeURIComponent(sub.slice("work/".length));
    const safeTarget = await storage.resolveSafeWorkPath(userId, meta.id, relPath);
    const st = await fsp.stat(safeTarget);
    if (!st.isFile()) {
      throw new Error(`Not a file: ${relPath}`);
    }
    if (st.size > MAX_MCP_FILE_READ_BYTES) {
      throw new Error(`File too large (${st.size} bytes; max ${MAX_MCP_FILE_READ_BYTES} bytes)`);
    }
    const raw = await fsp.readFile(safeTarget);
    const isBinary = raw.includes(0);
    if (isBinary) {
      return [{ uri, mimeType: "application/octet-stream", blob: raw.toString("base64") }];
    }
    return [{ uri, mimeType: "text/plain", text: raw.toString("utf8") }];
  }

  throw new Error(`Resource not found: ${uri}`);
}

async function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  userId: string,
  req: AuthenticatedRequest,
  deps: McpDeps
): Promise<string | McpContentBlock[]> {
  const { vmManager, storage, shares, domains, config } = deps;

  if (toolName === "kernbox_list_instances") {
    const instances = await vmManager.listViews(userId);
    return JSON.stringify({ instances }, null, 2);
  }

  if (toolName === "kernbox_list_templates") {
    const templates = await vmManager.listTemplates(userId);
    return JSON.stringify({ templates }, null, 2);
  }

  if (toolName === "kernbox_build_template") {
    const name = typeof args.name === "string" ? args.name : "";
    const recipe = typeof args.recipe === "string" ? args.recipe : "";
    const distro = isValidDistroId(args.distro) ? args.distro : "alpine";
    const ownerName = req.user?.name || req.user?.username || userId;
    const started = await vmManager.startTemplateBuild(userId, ownerName, {
      name,
      recipe,
      distro,
      description: typeof args.description === "string" ? args.description : undefined,
      shared: args.shared === true,
      startupCommand: typeof args.startupCommand === "string" ? args.startupCommand : undefined,
      memoryMiB: typeof args.memoryMiB === "number" ? args.memoryMiB : undefined,
      cpus: typeof args.cpus === "number" ? args.cpus : undefined,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined
    });
    const wait = args.wait !== false;
    const job = wait ? await vmManager.waitForTemplateBuild(userId, started.id) : started;
    const template = job.templateId ? await vmManager.getTemplate(userId, job.templateId) : null;
    return JSON.stringify({ job, template }, null, 2);
  }

  if (toolName === "kernbox_rebuild_template") {
    const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
    if (!templateId) throw new Error("templateId is required");
    const ownerName = req.user?.name || req.user?.username || userId;
    const started = await vmManager.rebuildTemplate(userId, ownerName, templateId, {
      recipe: typeof args.recipe === "string" ? args.recipe : undefined,
      description: typeof args.description === "string" ? args.description : undefined,
      shared: typeof args.shared === "boolean" ? args.shared : undefined,
      startupCommand: typeof args.startupCommand === "string" ? args.startupCommand : undefined,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined
    });
    const wait = args.wait !== false;
    const job = wait ? await vmManager.waitForTemplateBuild(userId, started.id) : started;
    const template = job.templateId ? await vmManager.getTemplate(userId, job.templateId) : null;
    return JSON.stringify({ job, template }, null, 2);
  }

  if (toolName === "kernbox_delete_template") {
    const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
    if (!templateId) throw new Error("templateId is required");
    await vmManager.deleteTemplate(userId, templateId);
    return JSON.stringify({ deleted: true, templateId });
  }

  if (toolName === "kernbox_import_oci_image") {
    const image = typeof args.image === "string" ? args.image.trim() : "";
    if (!image) throw new Error("image is required (e.g. 'python:3.12-alpine')");
    const ownerName = req.user?.name || req.user?.username || userId;
    const username = typeof args.username === "string" ? args.username : undefined;
    const password = typeof args.password === "string" ? args.password : undefined;
    const started = await vmManager.startOciTemplateImport(userId, ownerName, {
      image,
      name: typeof args.name === "string" ? args.name : undefined,
      description: typeof args.description === "string" ? args.description : undefined,
      shared: args.shared === true,
      startupCommand: typeof args.startupCommand === "string" ? args.startupCommand : undefined,
      memoryMiB: typeof args.memoryMiB === "number" ? args.memoryMiB : undefined,
      cpus: typeof args.cpus === "number" ? args.cpus : undefined,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined,
      auth: username || password ? { username, password } : undefined,
      allowInsecureHttp: args.allowInsecureHttp === true && config.allowPrivateNetwork
    });
    const wait = args.wait !== false;
    const job = wait ? await vmManager.waitForTemplateBuild(userId, started.id) : started;
    const template = job.templateId ? await vmManager.getTemplate(userId, job.templateId) : null;
    return JSON.stringify({ job, template }, null, 2);
  }

  if (toolName === "kernbox_open_repo") {
    const repoUrl = typeof args.repoUrl === "string" ? args.repoUrl.trim() : "";
    if (!repoUrl) throw new Error("repoUrl is required (e.g. 'https://github.com/owner/repo' or 'github:owner/repo')");
    const ownerName = req.user?.name || req.user?.username || userId;
    const started = await vmManager.startGitWorkspaceImport(userId, ownerName, {
      repoUrl,
      branch: typeof args.branch === "string" ? args.branch : undefined,
      token: typeof args.token === "string" ? args.token : undefined,
      name: typeof args.name === "string" ? args.name : undefined,
      distro:
        args.distro === "alpine" || args.distro === "debian" || args.distro === "base" ? args.distro : undefined,
      useDevcontainerImage: args.useDevcontainerImage !== false,
      runPostCreate: args.runPostCreate !== false,
      autoHibernate: typeof args.autoHibernate === "boolean" ? args.autoHibernate : undefined,
      memoryMiB: typeof args.memoryMiB === "number" ? args.memoryMiB : undefined,
      cpus: typeof args.cpus === "number" ? args.cpus : undefined,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined,
      allowInsecureHttp: args.allowInsecureHttp === true && config.allowPrivateNetwork
    });
    const wait = args.wait !== false;
    const job = wait ? await vmManager.waitForWorkspaceImport(userId, started.id) : started;
    const instance = job.instanceId ? await vmManager.getView(userId, job.instanceId) : null;
    return JSON.stringify({ job, instance }, null, 2);
  }

  if (toolName === "kernbox_list_domains") {
    const rawRef = typeof args.instanceId === "string" ? args.instanceId.trim() : "";
    let list = domains.listForUser(userId);
    if (rawRef) {
      const targetMeta = await storage.resolveInstanceMeta(userId, rawRef);
      if (!targetMeta) throw new Error(`Instance not found: "${rawRef}"`);
      list = domains.listForInstance(userId, targetMeta.id);
    }
    const proto = deps.appOrigin.startsWith("https://") ? "https" : "http";
    return JSON.stringify(
      {
        domains: list.map((d) => ({ ...d, url: `${proto}://${d.hostname}/` })),
        previewWildcardDomain: config.previewWildcardDomain,
        cloudronAliasDomains: config.cloudronAliasDomains,
        allowedCustomDomains: config.allowedCustomDomains,
        allowPublicDomainRoutes: config.allowPublicDomainRoutes,
        maxDomainsPerUser: config.maxDomainsPerUser
      },
      null,
      2
    );
  }

  if (toolName === "kernbox_create_instance") {
    const name = typeof args.name === "string" ? args.name : "";
    const distro = isValidDistroId(args.distro) ? args.distro : "alpine";
    const templateId = typeof args.template === "string" && args.template.trim() ? args.template.trim() : undefined;
    const desktop = typeof args.desktop === "boolean" ? args.desktop : undefined;
    const desktopSize =
      args.desktopSize === "800x600" || args.desktopSize === "1024x640" || args.desktopSize === "1280x720"
        ? args.desktopSize
        : undefined;
    const desktopBackend =
      args.desktopBackend === "wayland" || args.desktopBackend === "fbdev" ? args.desktopBackend : undefined;
    const sharedMount =
      args.sharedMount === "off" || args.sharedMount === "ro" || args.sharedMount === "rw"
        ? args.sharedMount
        : undefined;
    const swapMode =
      args.swapMode === "off" || args.swapMode === "zram" || args.swapMode === "zswap"
        ? args.swapMode
        : undefined;
    let instance = await vmManager.createInstance({
      autoStart: args.autoStart !== false,
      userId,
      name,
      distro,
      templateId,
      includeTemplateWork: typeof args.includeTemplateWork === "boolean" ? args.includeTemplateWork : undefined,
      desktop,
      desktopSize,
      desktopBackend,
      memoryMiB: typeof args.memoryMiB === "number" ? args.memoryMiB : undefined,
      cpus: typeof args.cpus === "number" ? args.cpus : undefined,
      swapMode,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined,
      network: typeof args.network === "boolean" ? args.network : undefined,
      sharedMount,
      allowGuestShare: typeof args.allowGuestShare === "boolean" ? args.allowGuestShare : undefined,
      keepAlive: typeof args.keepAlive === "boolean" ? args.keepAlive : undefined,
      autoStartOnBoot: args.autoStartOnBoot === true,
      autoHibernate: typeof args.autoHibernate === "boolean" ? args.autoHibernate : undefined,
      idleTimeoutMinutes:
        args.idleTimeoutMinutes === null
          ? null
          : typeof args.idleTimeoutMinutes === "number"
            ? args.idleTimeoutMinutes
            : undefined,
      wakeOnRequest: typeof args.wakeOnRequest === "boolean" ? args.wakeOnRequest : undefined,
      startupCommand: typeof args.startupCommand === "string" ? args.startupCommand : undefined
    });
    if (args.autoStart !== false && instance.computeMode === "server") {
      try {
        instance = await vmManager.startInstance(userId, instance.id);
      } catch (err) {
        return JSON.stringify({ instance, startError: err instanceof Error ? err.message : String(err) }, null, 2);
      }
    }
    return JSON.stringify({ instance }, null, 2);
  }

  const instanceRef = typeof args.instanceId === "string" ? args.instanceId.trim() : "";
  if (!instanceRef) {
    throw new Error("Missing instanceId (pass an instance ID or unique instance name)");
  }
  const meta = await storage.resolveInstanceMeta(userId, instanceRef);
  if (!meta) {
    throw new Error(`Instance not found: "${instanceRef}". Call kernbox_list_instances to see available instances.`);
  }
  const instanceId = meta.id;

  if (toolName === "kernbox_resize_disk") {
    const diskSizeGiB = typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : Number.parseInt(String(args.diskSizeGiB ?? ""), 10);
    if (!Number.isFinite(diskSizeGiB)) {
      throw new Error("diskSizeGiB must be an integer");
    }
    const result = await vmManager.resizeInstanceDisk(userId, instanceId, diskSizeGiB, {
      clearSnapshots: args.clearSnapshots === true
    });
    return JSON.stringify(result, null, 2);
  }

  if (toolName === "kernbox_list_ports") {
    const ports = await vmManager.listListeningPorts(userId, instanceId, { fresh: true });
    const origin = (req.headers.host ? `${req.protocol}://${req.headers.host}` : deps.appOrigin).replace(/\/+$/, "");
    const proto = deps.appOrigin.startsWith("https://") ? "https" : "http";
    const boundDomains = domains.listForInstance(userId, instanceId);
    const previews = ports.map((port) => ({
      port,
      previewUrl: `${origin}/preview/${encodeURIComponent(instanceId)}/${port}/`,
      ...(config.previewWildcardDomain
        ? { wildcardUrl: `${proto}://${port}-${instanceId}.${config.previewWildcardDomain}/` }
        : {}),
      customDomains: boundDomains.filter((d) => d.port === port).map((d) => `${proto}://${d.hostname}/`)
    }));
    return JSON.stringify({ instanceId, ports, previews }, null, 2);
  }

  if (toolName === "kernbox_start_instance") {
    const instance = await vmManager.startInstance(userId, instanceId, { cold: args.cold === true });
    return JSON.stringify({ instance }, null, 2);
  }

  if (toolName === "kernbox_hibernate_instance") {
    const instance = await vmManager.hibernateInstance(userId, instanceId);
    return JSON.stringify({ instance }, null, 2);
  }

  if (toolName === "kernbox_stop_instance") {
    const instance = await vmManager.stopInstance(userId, instanceId);
    return JSON.stringify({ instance }, null, 2);
  }

  if (toolName === "kernbox_delete_instance") {
    await vmManager.deleteInstance(userId, instanceId);
    return JSON.stringify({ deleted: true, instanceId });
  }

  if (toolName === "kernbox_clone_instance") {
    const name = typeof args.name === "string" ? args.name : undefined;
    const includeWork = typeof args.includeWork === "boolean" ? args.includeWork : undefined;
    let instance = await vmManager.cloneInstance(userId, instanceId, name, { includeWork });
    if (args.autoStart === true && instance.computeMode === "server") {
      instance = await vmManager.startInstance(userId, instance.id);
    }
    return JSON.stringify({ instance }, null, 2);
  }

  if (toolName === "kernbox_save_template") {
    const name = typeof args.name === "string" ? args.name : "";
    const description = typeof args.description === "string" ? args.description : undefined;
    const shared = args.shared === true;
    const includeWork = args.includeWork === true;
    const recipe = typeof args.recipe === "string" ? args.recipe : undefined;
    const ownerName = req.user?.name || req.user?.username || userId;
    const template = await vmManager.saveInstanceAsTemplate(userId, ownerName, instanceId, {
      name,
      description,
      shared,
      includeWork,
      recipe
    });
    return JSON.stringify({ template }, null, 2);
  }

  if (toolName === "kernbox_exec") {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) throw new Error("command is required");
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "/work";
    const autoStart = args.autoStart !== false;
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
    const res = await vmManager.execInInstance(userId, instanceId, "/bin/sh", ["-c", command], {
      cwd,
      autoStart,
      timeoutMs
    });
    return JSON.stringify(res, null, 2);
  }

  if (toolName === "kernbox_list_files") {
    const relPath = typeof args.path === "string" ? args.path : "";
    const files = await storage.listWorkFiles(userId, instanceId, relPath);
    return JSON.stringify({ path: relPath, files }, null, 2);
  }

  if (toolName === "kernbox_read_file") {
    const relPath = typeof args.path === "string" ? args.path : "";
    if (!relPath) throw new Error("path is required");
    const abs = await storage.resolveSafeWorkPath(userId, instanceId, relPath);
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw new Error("Target is not a regular file");
    if (st.size > MAX_MCP_FILE_READ_BYTES) {
      throw new Error(`File exceeds ${MAX_MCP_FILE_READ_BYTES} byte MCP read limit`);
    }
    return fsp.readFile(abs, "utf8");
  }

  if (toolName === "kernbox_write_file") {
    const relPath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : "";
    if (!relPath) throw new Error("path is required");
    const abs = await storage.resolveSafeWorkPath(userId, instanceId, relPath, { allowMissing: true });
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, "utf8");
    return JSON.stringify({ ok: true, path: relPath, bytes: Buffer.byteLength(content, "utf8") });
  }

  if (toolName === "kernbox_create_share") {
    const port = Number(args.port);
    const label = typeof args.label === "string" ? args.label : "";
    const ttlHours = typeof args.ttlHours === "number" && args.ttlHours > 0 ? args.ttlHours : null;
    const share = await shares.createShare({ userId, instanceId, port, label, ttlHours });
    const origin = req.headers.host ? `${req.protocol}://${req.headers.host}` : deps.appOrigin;
    return JSON.stringify({ share, url: `${origin}/share/${encodeURIComponent(share.token)}/` }, null, 2);
  }

  if (toolName === "kernbox_list_snapshots") {
    const snapshots = await vmManager.listSnapshots(userId, instanceId);
    return JSON.stringify({ snapshots }, null, 2);
  }

  if (toolName === "kernbox_create_snapshot") {
    const name = typeof args.name === "string" ? args.name : undefined;
    const stopAfter = args.stopAfter === true;
    const snapshot = await vmManager.createSnapshot(userId, instanceId, { name, stopAfter });
    return JSON.stringify({ snapshot }, null, 2);
  }

  if (toolName === "kernbox_restore_snapshot") {
    const snapshotId = typeof args.snapshotId === "string" ? args.snapshotId.trim() : "";
    if (!snapshotId) throw new Error("snapshotId is required");
    const instance = await vmManager.restoreSnapshot(userId, instanceId, snapshotId);
    return JSON.stringify({ restored: true, snapshotId, instance }, null, 2);
  }

  if (toolName === "kernbox_delete_snapshot") {
    const snapshotId = typeof args.snapshotId === "string" ? args.snapshotId.trim() : "";
    if (!snapshotId) throw new Error("snapshotId is required");
    const deleted = await vmManager.deleteSnapshot(userId, instanceId, snapshotId);
    return JSON.stringify({ deleted, snapshotId });
  }

  if (toolName === "kernbox_create_domain") {
    if (meta.computeMode === "browser") {
      throw new Error("Custom domain routing is only available for Server-Compute instances");
    }
    const hostname = typeof args.hostname === "string" ? args.hostname : "";
    const port = Number(args.port);
    const access = args.access === "public" ? "public" : "private";
    const preserveHost = args.preserveHost === true;
    const label = typeof args.label === "string" ? args.label : "";
    const domain = await domains.createRoute({ userId, instanceId, hostname, port, access, preserveHost, label });
    const proto = deps.appOrigin.startsWith("https://") ? "https" : "http";
    return JSON.stringify({ domain, url: `${proto}://${domain.hostname}/` }, null, 2);
  }

  if (toolName === "kernbox_delete_domain") {
    const routeId = typeof args.routeId === "string" ? args.routeId.trim() : "";
    if (!routeId) throw new Error("routeId is required");
    const removed = await domains.deleteRoute(userId, instanceId, routeId);
    if (!removed) throw new Error("Domain route not found");
    deps.onDomainRemoved?.(removed.hostname);
    return JSON.stringify({ deleted: true, routeId, hostname: removed.hostname });
  }

  if (toolName === "kernbox_screenshot") {
    const { png, width, height } = await vmManager.captureScreenshotPng(userId, instanceId, {
      autoStart: args.autoStart === true
    });
    return [
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
      { type: "text", text: JSON.stringify({ instanceId, width, height }) }
    ];
  }

  if (toolName === "kernbox_desktop_input") {
    if (!Array.isArray(args.actions) || args.actions.length === 0) {
      throw new Error("actions must be a non-empty array");
    }
    const completed = await vmManager.injectDesktopActions(userId, instanceId, args.actions as DesktopAction[]);
    const observe = args.observe !== false;
    if (!observe) {
      return JSON.stringify({ instanceId, completed });
    }
    const settleMs =
      typeof args.settleMs === "number" && Number.isFinite(args.settleMs)
        ? Math.max(0, Math.min(5000, Math.floor(args.settleMs)))
        : 60;
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
    const { png, width, height } = await vmManager.captureScreenshotPng(userId, instanceId);
    return [
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
      { type: "text", text: JSON.stringify({ instanceId, completed, width, height }) }
    ];
  }

  if (toolName === "kernbox_setup_ssh") {
    const rawKeys = args.publicKeys ?? args.publicKey ?? [];
    const publicKeys = parseSshPublicKeys(Array.isArray(rawKeys) ? rawKeys.map(String) : String(rawKeys));
    const port = sanitizeSshPort(args.port);
    const username = args.username === "root" ? "root" : "user";
    const allowRoot = args.allowRoot === true || username === "root";
    const installVsCodeDeps = args.installVsCodeDeps !== false;
    const persistOnBoot = args.persistOnBoot !== false;
    const autoStart = args.autoStart !== false;
    const origin = (req.headers.host ? `${req.protocol}://${req.headers.host}` : deps.appOrigin).replace(/\/+$/, "");
    const result = await setupInstanceSsh(vmManager, userId, instanceId, origin, {
      publicKeys,
      port,
      username,
      allowRoot,
      installVsCodeDeps,
      persistOnBoot,
      autoStart
    });
    return JSON.stringify(result, null, 2);
  }

  throw new Error(`Unhandled tool: ${toolName}`);
}
