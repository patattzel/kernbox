import fsp from "node:fs/promises";
import path from "node:path";
import type { Response } from "express";
import type { AuthenticatedRequest } from "./auth.js";
import type { AppConfig } from "./config.js";
import { isValidDistroId } from "./distro-manager.js";
import type { DomainRouteStore } from "./domains.js";
import type { PublicShareStore } from "./shares.js";
import type { InstanceStorage } from "./storage.js";
import type { DesktopAction, TokenScope } from "./types.js";
import type { VmManager } from "./vm-manager.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_MCP_FILE_READ_BYTES = 512 * 1024; // 512 KiB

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

interface McpToolDef {
  name: string;
  description: string;
  requiredScope: TokenScope;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "kernbox_list_instances",
    description: "List all Linux playground instances belonging to the authenticated Kernbox user.",
    requiredScope: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "kernbox_create_instance",
    description:
      "Create a new isolated Linux VM instance from a base distro (Alpine, Debian, BusyBox) or a saved custom template (ID or name) and optionally boot it immediately.",
    requiredScope: "full",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Instance name (1-48 chars)" },
        distro: { type: "string", enum: ["alpine", "debian", "base"], default: "alpine" },
        template: { type: "string", description: "Optional custom template ID or unique name (inherits its pre-installed OS overlay & defaults)" },
        includeTemplateWork: { type: "boolean", description: "Copy template /work skeleton if bundled (default true)" },
        desktop: { type: "boolean", description: "Enable graphical /dev/fb0 framebuffer desktop (default false)" },
        desktopSize: {
          type: "string",
          enum: ["800x600", "1024x640", "1280x720"],
          description: "Graphical /dev/fb0 resolution when desktop is enabled (default 1024x640)"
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
        keepAlive: { type: "boolean", description: "Disable idle auto-stop (default false)" },
        autoStartOnBoot: { type: "boolean", description: "Auto-start after app restart (default false)" },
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
    description: "Boot a stopped Linux instance.",
    requiredScope: "exec",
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
    inputSchema: {
      type: "object",
      required: ["instanceId"],
      properties: { instanceId: { type: "string" } }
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

function rpcError(res: Response, id: string | number | null | undefined, code: number, message: string): void {
  res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

interface McpDeps {
  vmManager: VmManager;
  storage: InstanceStorage;
  shares: PublicShareStore;
  domains: DomainRouteStore;
  config: AppConfig;
  appOrigin: string;
  onDomainRemoved?: (hostname: string) => void;
}

export function createMcpHandler(deps: McpDeps) {
  return async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const body = req.body as JsonRpcRequest | undefined;
    if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      rpcError(res, null, -32600, "Invalid JSON-RPC 2.0 request");
      return;
    }

    const { id, method, params = {} } = body;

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
      rpcResult(res, id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: "kernbox",
          version: "0.18.1"
        },
        instructions:
          "Kernbox provides isolated personal Linux 7.x sandboxes (Alpine/Debian/BusyBox). Use kernbox_list_instances or kernbox_create_instance, then kernbox_exec, kernbox_screenshot, kernbox_desktop_input, kernbox_list_ports, kernbox_create_domain, kernbox_build_template, and kernbox_read_file/kernbox_write_file."
      });
      return;
    }

    if (method === "tools/list") {
      const visibleTools = MCP_TOOLS.filter((t) => hasScope(req, t.requiredScope)).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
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
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: `Insufficient API token scope: '${toolName}' requires '${def.requiredScope}' scope.` }]
        });
        return;
      }

      const userId = req.user!.id;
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

    rpcError(res, id, -32601, `Method not found: ${method}`);
  };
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
    const sharedMount =
      args.sharedMount === "off" || args.sharedMount === "ro" || args.sharedMount === "rw"
        ? args.sharedMount
        : undefined;
    const swapMode =
      args.swapMode === "off" || args.swapMode === "zram" || args.swapMode === "zswap"
        ? args.swapMode
        : undefined;
    let instance = await vmManager.createInstance({
      userId,
      name,
      distro,
      templateId,
      includeTemplateWork: typeof args.includeTemplateWork === "boolean" ? args.includeTemplateWork : undefined,
      desktop,
      desktopSize,
      memoryMiB: typeof args.memoryMiB === "number" ? args.memoryMiB : undefined,
      cpus: typeof args.cpus === "number" ? args.cpus : undefined,
      swapMode,
      diskSizeGiB: typeof args.diskSizeGiB === "number" ? args.diskSizeGiB : undefined,
      network: typeof args.network === "boolean" ? args.network : undefined,
      sharedMount,
      allowGuestShare: typeof args.allowGuestShare === "boolean" ? args.allowGuestShare : undefined,
      keepAlive: typeof args.keepAlive === "boolean" ? args.keepAlive : undefined,
      autoStartOnBoot: args.autoStartOnBoot === true,
      startupCommand: typeof args.startupCommand === "string" ? args.startupCommand : undefined
    });
    if (args.autoStart !== false) {
      instance = await vmManager.startInstance(userId, instance.id);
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
    const instance = await vmManager.startInstance(userId, instanceId);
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

  throw new Error(`Unhandled tool: ${toolName}`);
}
