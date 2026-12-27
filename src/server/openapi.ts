export function buildOpenApiSpec(serverOrigin: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kernbox API",
      version: "0.21.4",
      description:
        "Self-hosted Linux playground & remote dev sandbox API powered by unkernel (Cloudron & Standalone Docker). Includes SSH-over-WebSocket (VS Code/Cursor Remote-SSH), OCI linux/arm64 image import, Wayland (wland) multi-window desktops, Scale-to-Zero Auto-Hibernate, and MCP 2026. Authenticate using `Authorization: Bearer kbx_...` Personal Access Tokens or MCP OAuth 2.1 tokens (`kbo_...` on `/mcp`). Path parameter `{id}` accepts either the full instance ID (e.g. `devbox-1a2b3c4d`) or a unique instance name (e.g. `devbox`)."
    },
    servers: [{ url: serverOrigin }],
    components: {
      securitySchemes: {
        adminSession: {
          type: "apiKey", in: "cookie", name: serverOrigin.startsWith("https://") ? "__Host-kernbox_session" : "kernbox_session",
          description: "Interactive session of a local administrator or an explicitly configured OIDC subject."
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kbx_...",
          description: "Personal Access Token created in Kernbox UI (scopes: read, exec, full) or OAuth 2.1 token (kbo_... on /mcp)."
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/health": {
        get: {
          summary: "Health check",
          security: [],
          responses: { "200": { description: "Server health and running VM summary" } }
        }
      },
      "/cli/kernbox-ssh": {
        get: {
          summary: "Download standalone zero-dependency kernbox-ssh CLI helper (Node >= 18) for VS Code / Cursor Remote-SSH & TCP port forwarding",
          security: [],
          responses: { "200": { description: "Executable Node.js CLI script (text/plain)" } }
        }
      },
      "/api/admin/mcp/registrations": {
        get: {
          summary: "List pending MCP registrations and capacity",
          security: [{ adminSession: [] }],
          responses: {
            "200": { description: "Registration policy, temporary pause, rolling quota, rejection counters and pending names, IDs, expiration times and busy flags" },
            "401": { description: "Sign in required" }, "403": { description: "Administrator session required" }
          }
        }
      },
      "/api/admin/mcp/registrations/pause": {
        put: {
          summary: "Pause new registrations for 15 minutes or resume them",
          description: "Requires the exact application Origin. The temporary pause ends on restart.",
          security: [{ adminSession: [] }],
          requestBody: { required: true, content: { "application/json": {
            schema: { type: "object", required: ["paused"], properties: { paused: { type: "boolean" } } }
          } } },
          responses: {
            "204": { description: "Policy applied" }, "400": { description: "Invalid pause request" },
            "401": { description: "Sign in required" }, "403": { description: "Administrator session and application Origin required" },
            "409": { description: "Registration disabled by server configuration" }
          }
        }
      },
      "/api/admin/mcp/registrations/{id}": {
        delete: {
          summary: "Remove an idle, unconfirmed MCP registration",
          description: "Requires the exact application Origin.",
          security: [{ adminSession: [] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "204": { description: "Registration removed" }, "409": { description: "In use or no longer pending" },
            "401": { description: "Sign in required" }, "403": { description: "Administrator session required" }
          }
        }
      },
      "/api/me": {
        get: {
          summary: "Current authenticated user & quota limits",
          responses: { "200": { description: "User profile and instance quotas" } }
        }
      },
      "/api/notifications": {
        get: {
          summary: "Poll real-time notifications emitted by in-guest `kernbox notify` (scope: read)",
          parameters: [{ name: "since", in: "query", schema: { type: "integer", default: 0 } }],
          responses: { "200": { description: "Recent user notifications and latest cursor ID" } }
        }
      },
      "/api/distros": {
        get: {
          summary: "List available Linux distributions (alpine, debian, base)",
          responses: { "200": { description: "Available distros" } }
        }
      },
      "/api/templates": {
        get: {
          summary: "List reusable custom VM templates (owned + shared) and recent blueprint/OCI builds (scope: read)",
          responses: { "200": { description: "Visible templates and build jobs" } }
        }
      },
      "/api/templates/from-instance": {
        post: {
          summary: "Save an existing instance as a reusable custom VM template / golden image (scope: full)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["instanceId", "name"],
                  properties: {
                    instanceId: { type: "string", description: "Source instance ID or unique name" },
                    name: { type: "string" },
                    description: { type: "string" },
                    shared: { type: "boolean", default: false },
                    includeWork: { type: "boolean", default: false },
                    recipe: { type: "string" }
                  }
                }
              }
            }
          },
          responses: { "201": { description: "Created template" } }
        }
      },
      "/api/templates/build": {
        post: {
          summary: "Build a new custom VM template asynchronously from a declarative setup recipe (scope: full)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name", "recipe"],
                  properties: {
                    name: { type: "string" },
                    description: { type: "string" },
                    shared: { type: "boolean", default: false },
                    distro: { type: "string", enum: ["alpine", "debian", "base"], default: "alpine" },
                    recipe: { type: "string", description: "Shell script run as root inside a temporary build VM" },
                    startupCommand: { type: "string" },
                    memoryMiB: { type: "integer" },
                    cpus: { type: "integer" },
                    diskSizeGiB: { type: "integer", description: "Sparse ext4 OS overlay disk size in GiB (min 4)" },
                    desktop: { type: "boolean" },
                    desktopSize: { type: "string", enum: ["800x600", "1024x640", "1280x720"] },
                    desktopBackend: { type: "string", enum: ["fbdev", "wayland"], default: "fbdev" },
                    keepAlive: { type: "boolean" }
                  }
                }
              }
            }
          },
          responses: { "202": { description: "Started blueprint build job" } }
        }
      },
      "/api/templates/import-oci": {
        post: {
          summary: "Import any linux/arm64 OCI/Docker image from an OCI Distribution v2 registry into a reusable Kernbox template (no Docker daemon; scope: full)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["image"],
                  properties: {
                    image: { type: "string", description: "OCI image ref (e.g. python:3.12-alpine, node:22-slim, ghcr.io/org/app:v1)" },
                    name: { type: "string", description: "Optional template name override" },
                    description: { type: "string" },
                    shared: { type: "boolean", default: false },
                    startupCommand: { type: "string", description: "Optional startup command override (defaults to OCI ENTRYPOINT/CMD)" },
                    memoryMiB: { type: "integer" },
                    cpus: { type: "integer" },
                    diskSizeGiB: { type: "integer" },
                    username: { type: "string", description: "Optional private registry username" },
                    password: { type: "string", description: "Optional private registry password or token" }
                  }
                }
              }
            }
          },
          responses: { "202": { description: "Started OCI image import job" } }
        }
      },
      "/api/templates/builds/{jobId}": {
        get: {
          summary: "Poll live status and log output of a blueprint build or OCI image import job (scope: read)",
          parameters: [{ name: "jobId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "TemplateBuildJob status and log" } }
        }
      },
      "/api/workspaces/import-git": {
        post: {
          summary: "Clone a Git repository (with optional .devcontainer/devcontainer.json & linux/arm64 OCI image support) into a ready-to-code Server-VM workspace (scope: full)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["repoUrl"],
                  properties: {
                    repoUrl: { type: "string", description: "HTTPS Git URL or github:owner/repo shorthand" },
                    branch: { type: "string", description: "Optional Git branch or tag" },
                    token: { type: "string", description: "Optional Git HTTPS access token for private repositories (never persisted)" },
                    name: { type: "string", description: "Optional workspace instance name override" },
                    distro: { type: "string", enum: ["alpine", "debian", "base"], default: "debian", description: "Fallback base distro when no devcontainer OCI image is used" },
                    useDevcontainerImage: { type: "boolean", default: false },
                    runPostCreate: { type: "boolean", default: false, description: "Trust repository environment and both postCreateCommand and postStartCommand. Commands can read VM secrets." },
                    autoStart: { type: "boolean", default: true },
                    strictDevcontainerImage: { type: "boolean", default: false, description: "Import the configured image and fail if it is unavailable" },
                    autoHibernate: { type: "boolean" },
                    memoryMiB: { type: "integer" },
                    cpus: { type: "integer" },
                    diskSizeGiB: { type: "integer" }
                  }
                }
              }
            }
          },
          responses: { "202": { description: "Started Git/devcontainer workspace import job" } }
        }
      },
      "/api/workspaces/imports": {
        get: {
          summary: "List recent Git workspace imports and their logs (scope: full)",
          responses: { "200": { description: "Recent jobs for the authenticated user" } }
        }
      },
      "/api/workspaces/imports/{jobId}": {
        get: {
          summary: "Poll live status, discovered devcontainer metadata, and logs of a Git workspace import job (scope: full)",
          parameters: [{ name: "jobId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "WorkspaceImportJob status and log" } }
        }
      },
      "/api/templates/{id}": {
        patch: {
          summary: "Update owned template metadata, sharing, startupCommand, or recipe (scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Updated template" } }
        },
        delete: {
          summary: "Delete an owned custom template (scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Deleted" } }
        }
      },
      "/api/templates/{id}/disk.kwsparse": {
        get: {
          summary: "Download gzipped kwsparse golden image for booting a custom template inside Browser-Compute VMs (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Gzipped kwsparse disk binary" } }
        }
      },
      "/api/templates/{id}/rebuild": {
        post: {
          summary: "Rebuild an owned recipe-based template from scratch in a temporary VM (scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "202": { description: "Started rebuild job" } }
        }
      },
      "/api/instances": {
        get: {
          summary: "List your Linux instances (scope: read)",
          responses: { "200": { description: "Array of instances" } }
        },
        post: {
          summary: "Create a new Linux instance from a base distro or custom/OCI template (scope: full)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string" },
                    distro: { type: "string", enum: ["alpine", "debian", "base"], default: "alpine" },
                    templateId: { type: "string", description: "Optional custom or OCI template ID or unique name" },
                    includeTemplateWork: { type: "boolean", default: true },
                    computeMode: { type: "string", enum: ["server", "browser"], default: "server" },
                    desktop: { type: "boolean", default: false, description: "Enable graphical desktop (/dev/fb0 or Wayland wland)" },
                    desktopSize: { type: "string", enum: ["800x600", "1024x640", "1280x720"], default: "1024x640" },
                    desktopBackend: { type: "string", enum: ["fbdev", "wayland"], default: "fbdev", description: "Desktop display backend: 'fbdev' (/dev/fb0 Xorg + Computer-Use) or 'wayland' (wland multi-window compositor)" },
                    memoryMiB: { type: "integer", default: 512 },
                    cpus: { type: "integer", default: 2 },
                    swapMode: {
                      type: "string",
                      enum: ["off", "zram", "zswap"],
                      default: "zram",
                      description: "Guest swap mode (zram compressed RAM, zswap + disk swapfile, or off)"
                    },
                    diskSizeGiB: { type: "integer", default: 4, description: "Sparse ext4 OS overlay disk size in GiB (min 4)" },
                    network: { type: "boolean", default: true },
                    sharedMount: { type: "string", enum: ["off", "ro", "rw"], default: "off" },
                    allowGuestShare: { type: "boolean", default: false },
                    browserSerial: { type: "boolean", default: false },
                    browserUsb: { type: "boolean", default: false },
                    browserBluetooth: { type: "boolean", default: false },
                    keepAlive: { type: "boolean", default: false },
                    autoHibernate: { type: "boolean", default: false, description: "Hibernate to live RAM checkpoint on idle instead of stopping" },
                    idleTimeoutMinutes: { type: "integer", minimum: 1, maximum: 1440, description: "Optional per-instance idle timeout override in minutes" },
                    wakeOnRequest: { type: "boolean", default: true, description: "Wake hibernated VM transparently on incoming HTTP/WS/MCP traffic" },
                    autoStartOnBoot: { type: "boolean", default: false },
                    startupCommand: { type: "string", default: "" },
                    autoStart: { type: "boolean", default: false }
                  }
                }
              }
            }
          },
          responses: { "201": { description: "Created instance" } }
        }
      },
      "/api/instances/migrate": {
        post: {
          summary: "One-click migrate legacy instances (enable zram swap, clean incompatible snapshots, optionally restart running VMs; scope: full)",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    enableZram: { type: "boolean", default: true },
                    cleanIncompatibleSnapshots: { type: "boolean", default: true },
                    restartRunning: { type: "boolean", default: true }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "Migration summary and updated instances" } }
        }
      },
      "/api/instances/{id}": {
        get: {
          summary: "Get instance details (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Instance view" } }
        },
        patch: {
          summary: "Update instance settings (scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Updated instance" } }
        },
        delete: {
          summary: "Delete instance and all data (scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Deleted" } }
        }
      },
      "/api/instances/{id}/resize-disk": {
        post: {
          summary: "Expand a stopped Server-Compute instance's sparse OS overlay disk (grow-only, scope: full)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["diskSizeGiB"],
                  properties: {
                    diskSizeGiB: { type: "integer", description: "Target logical disk size in GiB (must be larger than current)" },
                    clearSnapshots: { type: "boolean", default: false }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "Expanded instance and resize summary" } }
        }
      },
      "/api/instances/{id}/ports": {
        get: {
          summary: "List active listening TCP ports inside a running instance (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Sorted listening TCP port numbers" } }
        }
      },
      "/api/instances/{id}/ssh/info": {
        get: {
          summary: "Get SSH-over-WebSocket connection guide (~/.ssh/config, VS Code/Cursor Remote-SSH commands, and sshd status; scope: read)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "port", in: "query", schema: { type: "integer", default: 22 } },
            { name: "username", in: "query", schema: { type: "string", enum: ["user", "root"], default: "user" } }
          ],
          responses: { "200": { description: "SSH config snippet, CLI install command, and sshdListening status" } }
        }
      },
      "/api/instances/{id}/ssh/setup": {
        post: {
          summary: "One-click install/configure loopback-only OpenSSH server (sshd) and authorized public keys inside a VM for VS Code / Cursor Remote-SSH (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["publicKeys"],
                  properties: {
                    publicKeys: { type: "array", items: { type: "string" }, description: "One or more OpenSSH public keys" },
                    port: { type: "integer", default: 22 },
                    username: { type: "string", enum: ["user", "root"], default: "user" },
                    allowRoot: { type: "boolean", default: false },
                    installVsCodeDeps: { type: "boolean", default: true },
                    persistOnBoot: { type: "boolean", default: true },
                    autoStart: { type: "boolean", default: true }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "Configured SSH status, ~/.ssh/config snippet, and VS Code/Cursor commands" } }
        }
      },
      "/api/instances/{id}/start": {
        post: {
          summary: "Boot instance or wake from hibernation (pass cold: true to force cold boot; scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Running instance" } }
        }
      },
      "/api/instances/{id}/hibernate": {
        post: {
          summary: "Hibernate a running Server-Compute instance to a live RAM checkpoint and release 100% of guest RAM (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Hibernated instance" } }
        }
      },
      "/api/instances/{id}/wake": {
        post: {
          summary: "Wake a hibernated instance (optionally waiting until waitForPort accepts TCP connections; scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Running instance" } }
        }
      },
      "/api/instances/{id}/stop": {
        post: {
          summary: "Stop instance cleanly (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Stopped instance" } }
        }
      },
      "/api/instances/{id}/restart": {
        post: {
          summary: "Restart instance (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Restarted instance" } }
        }
      },
      "/api/instances/{id}/screenshot": {
        post: {
          summary: "Capture an 8-bit RGBA PNG screenshot from a desktop-enabled instance's /dev/fb0 framebuffer (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    autoStart: { type: "boolean", default: false }
                  }
                }
              }
            }
          },
          responses: {
            "200": {
              description: "Base64-encoded PNG screenshot and dimensions",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["image", "mimeType", "width", "height"],
                    properties: {
                      image: { type: "string", description: "Base64-encoded PNG bytes" },
                      mimeType: { type: "string", const: "image/png" },
                      width: { type: "integer" },
                      height: { type: "integer" }
                    }
                  }
                }
              }
            },
            "409": { description: "Instance stopped or desktop not enabled" }
          }
        }
      },
      "/api/instances/{id}/display/actions": {
        post: {
          summary: "Inject a batch of GUI mouse/keyboard/scroll/wait actions via Linux evdev (max 24, scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["actions"],
                  properties: {
                    actions: { type: "array", minItems: 1, maxItems: 24, items: { type: "object" } },
                    observe: { type: "boolean", default: true },
                    settleMs: { type: "integer", minimum: 0, maximum: 5000 }
                  }
                }
              }
            }
          },
          responses: {
            "200": { description: "Completed action count and optional post-action PNG observation" },
            "409": { description: "Instance stopped or desktop not enabled" }
          }
        }
      },
      "/api/instances/{id}/exec": {
        post: {
          summary: "Execute a command inside the VM and return JSON or live NDJSON stream (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    command: { type: "string", description: "Executable or shell script when shell=true" },
                    args: { type: "array", items: { type: "string" } },
                    argv: { type: "array", items: { type: "string" }, description: "Direct argv vector ([cmd, ...args]); alternative to command+args" },
                    env: { type: "object", additionalProperties: { type: "string" }, description: "Extra environment variables merged with instance secrets" },
                    shell: { type: "boolean", default: false, description: "Run `command` via `/bin/sh -c`" },
                    cwd: { type: "string", description: "Optional working directory (e.g. /work)" },
                    autoStart: { type: "boolean", default: false, description: "Boot instance automatically if stopped" },
                    timeoutMs: { type: "integer", default: 30000, maximum: 300000 },
                    stream: { type: "boolean", default: false, description: "Stream stdout/stderr/exit events as application/x-ndjson" }
                  }
                }
              }
            }
          },
          responses: {
            "200": {
              description: "Buffered JSON execution result or application/x-ndjson event stream",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      stdout: { type: "string" },
                      stderr: { type: "string" },
                      exitCode: { type: ["integer", "null"] },
                      durationMs: { type: "integer" },
                      timedOut: { type: "boolean" },
                      truncated: { type: "boolean" }
                    }
                  }
                },
                "application/x-ndjson": {
                  schema: { type: "string", description: "Newline-delimited JSON objects ({type:'stdout'|'stderr',data} and {type:'exit',code})" }
                }
              }
            }
          }
        }
      },
      "/api/instances/{id}/guest-files": {
        get: {
          summary: "Binary-safe /work directory listing (mode=list) or base64 file read up to 16 MiB (mode=read, scope: read)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" }, description: "Relative /work path or /work/... path" },
            { name: "mode", in: "query", schema: { type: "string", enum: ["list", "read"] } },
            { name: "maxBytes", in: "query", schema: { type: "integer", maximum: 16777216 } }
          ],
          responses: { "200": { description: "Entry array (mode=list) or { content: '<base64>' } (mode=read)" } }
        },
        post: {
          summary: "Binary-safe base64 file write into /work up to 16 MiB with optional executable bit (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["path", "content"],
                  properties: {
                    path: { type: "string" },
                    content: { type: "string", description: "Base64-encoded file bytes (max 16 MiB)" },
                    executable: { type: "boolean", default: false }
                  }
                }
              }
            }
          },
          responses: { "200": { description: "{ ok: true }" } }
        }
      },
      "/api/instances/{id}/files": {
        get: {
          summary: "List files in /work (scope: read)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", schema: { type: "string" } }
          ],
          responses: { "200": { description: "Directory listing" } }
        },
        delete: {
          summary: "Delete file or directory in /work (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Deleted" } }
        }
      },
      "/api/instances/{id}/files/content": {
        get: {
          summary: "Read a UTF-8 text/code file from /work for inline editing (up to 512 KiB, scope: read)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "UTF-8 file content and metadata" } }
        },
        put: {
          summary: "Save UTF-8 text/code content to a file inside /work (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Saved file metadata" } }
        }
      },
      "/api/instances/{id}/files/upload": {
        put: {
          summary: "Upload raw file into /work (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", required: true, schema: { type: "string" } }
          ],
          responses: { "201": { description: "Uploaded" } }
        }
      },
      "/api/instances/{id}/files/download": {
        get: {
          summary: "Download file from /work (scope: read)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "path", in: "query", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Raw file bytes" } }
        }
      },
      "/api/instances/{id}/export": {
        get: {
          summary: "Export instance as sparse .kernbox.tar.gz (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Gzip tar archive" } }
        }
      },
      "/api/instances/import": {
        post: {
          summary: "Import a .kernbox.tar.gz archive as a new instance (scope: full)",
          parameters: [{ name: "name", in: "query", schema: { type: "string" } }],
          responses: { "201": { description: "Imported instance" } }
        }
      },
      "/api/instances/{id}/snapshots": {
        get: {
          summary: "List live VM snapshots/checkpoints for an instance (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Array of VM snapshots" } }
        },
        post: {
          summary: "Capture a live RAM + disk checkpoint of a running Server-VM (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string", description: "Optional checkpoint name" },
                    stopAfter: { type: "boolean", default: false, description: "Suspend/stop VM immediately after committing snapshot" }
                  }
                }
              }
            }
          },
          responses: { "201": { description: "Created snapshot metadata" } }
        }
      },
      "/api/instances/{id}/snapshots/{snapId}/restore": {
        post: {
          summary: "Restore an instance to a saved RAM + disk snapshot (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "snapId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Restored running instance" } }
        }
      },
      "/api/instances/{id}/snapshots/{snapId}": {
        delete: {
          summary: "Delete a saved VM snapshot (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "snapId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Deleted" } }
        }
      },
      "/api/instances/{id}/shares": {
        get: {
          summary: "List public preview share links (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Active shares" } }
        },
        post: {
          summary: "Create a public preview share link for a guest port (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "201": { description: "Created share link" } }
        }
      },
      "/api/domains": {
        get: {
          summary: "List custom domain routes owned by the authenticated user and server domain settings (scope: read)",
          responses: { "200": { description: "Custom domain routes and wildcard preview config" } }
        }
      },
      "/api/instances/{id}/domains": {
        get: {
          summary: "List custom domain routes mapped to an instance (scope: read)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Instance custom domain routes" } }
        },
        post: {
          summary: "Map a Cloudron alias domain to a guest TCP port at root / without CSP sandbox (scope: exec)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["hostname", "port"],
                  properties: {
                    hostname: { type: "string", description: "Cloudron alias domain (e.g. zeronet.example.com)" },
                    port: { type: "integer", minimum: 1, maximum: 65535 },
                    access: { type: "string", enum: ["private", "public"], default: "private" },
                    preserveHost: { type: "boolean", default: false },
                    label: { type: "string" }
                  }
                }
              }
            }
          },
          responses: { "201": { description: "Created custom domain route" } }
        }
      },
      "/api/instances/{id}/domains/{routeId}": {
        patch: {
          summary: "Update a custom domain route's port, access mode, host-forwarding, or label (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "routeId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Updated custom domain route" } }
        },
        delete: {
          summary: "Remove a custom domain route and sever active WebSocket tunnels (scope: exec)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "routeId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Deleted" } }
        }
      },
      "/auth/local/setup": {
        post: {
          summary: "First-run local admin account creation when Local Auth is enabled and no local users exist",
          security: [],
          responses: { "201": { description: "Created admin user and session cookie" } }
        }
      },
      "/auth/local/login": {
        post: {
          summary: "Sign in with a local username and password (scrypt-verified, rate-limited)",
          security: [],
          responses: { "200": { description: "Authenticated local user and session cookie" } }
        }
      },
      "/auth/local/register": {
        post: {
          summary: "Self-register a local account when LOCAL_AUTH_ALLOW_SIGNUP=true",
          security: [],
          responses: { "201": { description: "Created local user and session cookie" } }
        }
      },
      "/.well-known/oauth-protected-resource": {
        get: {
          summary: "RFC 9728 OAuth 2.1 Protected Resource Metadata for MCP clients",
          security: [],
          responses: { "200": { description: "Protected resource metadata JSON" } }
        }
      },
      "/.well-known/oauth-authorization-server": {
        get: {
          summary: "RFC 8414 OAuth 2.1 Authorization Server Metadata for MCP clients",
          security: [],
          responses: { "200": { description: "Authorization server metadata JSON" } }
        }
      },
      "/oauth/register": {
        post: {
          summary: "RFC 7591 Dynamic Client Registration (public PKCE clients)",
          security: [],
          responses: { "201": { description: "Registered OAuth client metadata" } }
        }
      },
      "/oauth/authorize": {
        get: {
          summary: "OAuth 2.1 Authorization Code + PKCE S256 consent screen",
          responses: { "200": { description: "HTML consent screen" }, "302": { description: "Redirect to sign-in or client redirect_uri" } }
        }
      },
      "/oauth/token": {
        post: {
          summary: "OAuth 2.1 Token endpoint (authorization_code with PKCE S256 + refresh_token rotation)",
          security: [],
          responses: { "200": { description: "Issued access_token (kbo_...) and refresh_token (kbr_...)" } }
        }
      },
      "/oauth/revoke": {
        post: {
          summary: "RFC 7009 OAuth 2.1 Token Revocation",
          security: [],
          responses: { "200": { description: "Token revoked" } }
        }
      },
      "/mcp": {
        options: {
          summary: "MCP Streamable HTTP (2026-07-28 .. 2025-03-26) CORS preflight",
          security: [],
          responses: { "204": { description: "Allowed methods and MCP headers" } }
        },
        get: {
          summary: "MCP Streamable HTTP SSE probe (returns 405 Method Not Allowed with Allow: POST, DELETE, OPTIONS)",
          security: [],
          responses: { "405": { description: "Streamable HTTP uses POST /mcp" } }
        },
        delete: {
          summary: "Terminate an MCP session (Mcp-Session-Id)",
          security: [],
          responses: { "204": { description: "Session closed" } }
        },
        post: {
          summary: "Streamable HTTP Model Context Protocol (2026-07-28 .. 2025-03-26) JSON-RPC 2.0 endpoint — 30 tools, Tasks, Elicitation, Resources, Prompts & OAuth 2.1",
          responses: {
            "200": { description: "JSON-RPC 2.0 MCP response" },
            "202": { description: "JSON-RPC notification accepted" },
            "401": { description: "Unauthorized with RFC 9728 WWW-Authenticate resource_metadata pointer" }
          }
        }
      }
    }
  };
}
