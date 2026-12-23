export function buildOpenApiSpec(serverOrigin: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kernbox API",
      version: "0.18.0",
      description:
        "Self-hosted Linux playground & code-execution sandbox API powered by unkernel on Cloudron. Authenticate using `Authorization: Bearer kbx_...` Personal Access Tokens. Path parameter `{id}` accepts either the full instance ID (e.g. `devbox-1a2b3c4d`) or a unique instance name (e.g. `devbox`)."
    },
    servers: [{ url: serverOrigin }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kbx_...",
          description: "Personal Access Token created in Kernbox UI (scopes: read, exec, full)."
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
          summary: "List reusable custom VM templates (owned + shared) and recent blueprint builds (scope: read)",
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
                    keepAlive: { type: "boolean" }
                  }
                }
              }
            }
          },
          responses: { "202": { description: "Started blueprint build job" } }
        }
      },
      "/api/templates/builds/{jobId}": {
        get: {
          summary: "Poll live status and log output of a blueprint template build job (scope: read)",
          parameters: [{ name: "jobId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "TemplateBuildJob status and log" } }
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
          summary: "Create a new Linux instance from a base distro or custom template (scope: full)",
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
                    templateId: { type: "string", description: "Optional custom template ID or unique name" },
                    includeTemplateWork: { type: "boolean", default: true },
                    computeMode: { type: "string", enum: ["server", "browser"], default: "server" },
                    desktop: { type: "boolean", default: false, description: "Enable graphical /dev/fb0 framebuffer desktop" },
                    desktopSize: { type: "string", enum: ["800x600", "1024x640", "1280x720"], default: "1024x640" },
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
      "/api/instances/{id}/start": {
        post: {
          summary: "Boot instance (scope: exec)",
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
      "/mcp": {
        options: {
          summary: "MCP Streamable HTTP (2025-03-26) CORS preflight",
          security: [],
          responses: { "204": { description: "Allowed methods and MCP headers" } }
        },
        get: {
          summary: "Stateless MCP Streamable HTTP SSE probe (returns 405 Method Not Allowed with Allow: POST, DELETE, OPTIONS)",
          security: [],
          responses: { "405": { description: "Stateless Streamable HTTP does not expose GET SSE" } }
        },
        delete: {
          summary: "Stateless MCP Streamable HTTP session termination no-op",
          security: [],
          responses: { "204": { description: "Session closed" } }
        },
        post: {
          summary: "Streamable HTTP Model Context Protocol (MCP 2025-03-26) JSON-RPC 2.0 endpoint (27 tools)",
          responses: { "200": { description: "JSON-RPC 2.0 MCP response" }, "202": { description: "JSON-RPC notification accepted" } }
        }
      }
    }
  };
}
