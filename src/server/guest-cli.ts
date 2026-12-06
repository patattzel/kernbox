import type { HostCommandContext, WorkerKernel } from "unkernel/node";
import type { InstanceMeta, InstanceSnapshotSummary, InstanceView, PublicShare } from "./types.js";

/**
 * Parses Linux `/proc/net/tcp` and `/proc/net/tcp6` content and returns sorted
 * unique TCP port numbers currently in the `0A` (`TCP_LISTEN`) state.
 */
export function parseProcNetTcpListeningPorts(rawTcp: string, rawTcp6 = ""): number[] {
  const ports = new Set<number>();
  const parse = (raw: string) => {
    const lines = raw.split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      // Format: sl local_address rem_address st ...
      if (parts.length < 4) continue;
      const state = parts[3].toUpperCase();
      if (state !== "0A") continue; // 0A = TCP_LISTEN
      const localAddr = parts[1];
      const colonIdx = localAddr.lastIndexOf(":");
      if (colonIdx < 0) continue;
      const portHex = localAddr.slice(colonIdx + 1);
      const port = Number.parseInt(portHex, 16);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        ports.add(port);
      }
    }
  };
  parse(rawTcp);
  if (rawTcp6) parse(rawTcp6);
  return [...ports].sort((a, b) => a - b);
}

export interface GuestCliCallbacks {
  getMeta: () => Promise<InstanceMeta | null>;
  getMeshHostname: (meta: InstanceMeta) => string;
  listPeers: () => Promise<InstanceView[]>;
  listListeningPorts: () => Promise<number[]>;
  listSnapshots: () => Promise<InstanceSnapshotSummary[]>;
  createSnapshot: (name?: string) => Promise<InstanceSnapshotSummary>;
  createShare: (port: number, ttlHours?: number | null) => Promise<{ share: PublicShare; url: string }>;
  notify: (message: string, kind: "info" | "success" | "error") => void;
  appOrigin: string;
}

const HELP_TEXT = `Kernbox Guest CLI — control your Kernbox host directly from inside this VM

Usage:
  kernbox info                           Show instance identity, mesh host, mounts & limits
  kernbox peers                          List your other Kernbox instances on the private mesh
  kernbox ports                          List active listening TCP ports and preview paths
  kernbox snapshot [list]                List live RAM+disk snapshots of this instance
  kernbox snapshot create [name]         Capture a live RAM+disk checkpoint right now
  kernbox share <port> [ttl-hours]       Publish 127.0.0.1:<port> via a public /share/ link
  kernbox notify [--success|--error] <msg>
                                         Send a live toast notification to your Kernbox Web UI

Examples:
  kernbox ports
  kernbox share 8080 24
  kernbox snapshot create before-migration
  kernbox notify --success "Build finished in /work/dist"
`;

/**
 * Registers the `kernbox` host command (`/run/kw/bin/kernbox`, first on PATH)
 * inside a running unkernel VM via `vm.addCommand()`.
 */
export async function registerKernboxGuestCli(vm: WorkerKernel, cb: GuestCliCallbacks): Promise<void> {
  await vm.addCommand("kernbox", async (ctx: HostCommandContext) => {
    const outWriter = ctx.stdout.getWriter();
    const errWriter = ctx.stderr.getWriter();
    const writeOut = (s: string) => outWriter.write(s);
    const writeErr = (s: string) => errWriter.write(s);

    try {
      const args = ctx.args;
      const sub = (args[0] || "help").toLowerCase();

      if (sub === "help" || sub === "-h" || sub === "--help") {
        await writeOut(HELP_TEXT);
        return 0;
      }

      if (sub === "info") {
        const meta = await cb.getMeta();
        if (!meta) {
          await writeErr("kernbox: instance metadata unavailable\n");
          return 1;
        }
        const meshHost = cb.getMeshHostname(meta);
        const sharedDesc =
          meta.sharedMount === "rw"
            ? "/shared (read-write, private to your account)"
            : meta.sharedMount === "ro"
              ? "/shared (read-only, private to your account)"
              : "disabled";
        const baseOrigin = cb.appOrigin.replace(/\/+$/, "");
        await writeOut(
          `Instance:      ${meta.name} (${meta.id})\n` +
            `Distro:        ${meta.distro}\n` +
            `Compute:       ${meta.computeMode}\n` +
            `Resources:     ${meta.memoryMiB} MiB RAM, ${meta.cpus} vCPU${meta.cpus > 1 ? "s" : ""}\n` +
            `Mesh Hostname: ${meshHost}\n` +
            `Workspace:     /work (persistent)\n` +
            `Shared Folder: ${sharedDesc}\n` +
            `Guest Shares:  ${meta.allowGuestShare ? "enabled (kernbox share allowed)" : "disabled (enable in Instance Settings)"}\n` +
            `Egress Policy: ${meta.egressPolicy.mode}${meta.egressPolicy.domains.length ? ` (${meta.egressPolicy.domains.join(", ")})` : ""}\n` +
            `Preview Base:  ${baseOrigin}/preview/${meta.id}/<port>/\n`
        );
        return 0;
      }

      if (sub === "peers") {
        const peers = await cb.listPeers();
        if (peers.length === 0) {
          await writeOut("No instances found.\n");
          return 0;
        }
        await writeOut("STATUS    COMPUTE  NAME                  MESH HOSTNAME\n");
        for (const p of peers) {
          const st = p.status.padEnd(9);
          const cm = p.computeMode.padEnd(8);
          const nm = p.name.slice(0, 20).padEnd(21);
          await writeOut(`${st} ${cm} ${nm} ${p.meshHostname}\n`);
        }
        return 0;
      }

      if (sub === "ports") {
        const meta = await cb.getMeta();
        const ports = await cb.listListeningPorts();
        if (ports.length === 0) {
          await writeOut("No listening TCP ports detected inside this VM.\n");
          return 0;
        }
        const baseOrigin = cb.appOrigin.replace(/\/+$/, "");
        for (const port of ports) {
          const previewUrl = meta ? `${baseOrigin}/preview/${meta.id}/${port}/` : `/preview/<id>/${port}/`;
          await writeOut(`:${String(port).padEnd(6)} ${previewUrl}\n`);
        }
        return 0;
      }

      if (sub === "snapshot" || sub === "snap") {
        const action = (args[1] || "list").toLowerCase();
        if (action === "list" || action === "ls") {
          const snaps = await cb.listSnapshots();
          if (snaps.length === 0) {
            await writeOut("No snapshots saved for this instance.\n");
            return 0;
          }
          for (const s of snaps) {
            const mb = (s.sizeBytes / (1024 * 1024)).toFixed(1);
            await writeOut(`${s.id}  ${s.name}  (${mb} MiB, ${s.createdAt})\n`);
          }
          return 0;
        }
        if (action === "create" || action === "save") {
          const label = args.slice(2).join(" ").trim() || undefined;
          const created = await cb.createSnapshot(label);
          const mb = (created.sizeBytes / (1024 * 1024)).toFixed(1);
          await writeOut(`Snapshot created: ${created.name} (${created.id}, ${mb} MiB)\n`);
          return 0;
        }
        await writeErr(`kernbox snapshot: unknown action "${action}" (use "list" or "create [name]")\n`);
        return 1;
      }

      if (sub === "share") {
        const port = Number.parseInt(args[1] || "", 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          await writeErr("Usage: kernbox share <port> [ttl-hours]\n");
          return 1;
        }
        let ttlHours: number | null = null;
        if (args[2] !== undefined) {
          const parsed = Number.parseFloat(args[2]);
          if (!Number.isFinite(parsed) || parsed < 0) {
            await writeErr("kernbox share: ttl-hours must be a positive number (or 0 for no expiry)\n");
            return 1;
          }
          ttlHours = parsed > 0 ? parsed : null;
        }
        const { share, url } = await cb.createShare(port, ttlHours);
        await writeOut(`${url}\n`);
        if (share.expiresAt) {
          await writeOut(`Expires: ${share.expiresAt}\n`);
        }
        return 0;
      }

      if (sub === "notify") {
        let kind: "info" | "success" | "error" = "info";
        const msgParts: string[] = [];
        for (const a of args.slice(1)) {
          if (a === "--success" || a === "-s") {
            kind = "success";
          } else if (a === "--error" || a === "-e") {
            kind = "error";
          } else if (a === "--info" || a === "-i") {
            kind = "info";
          } else {
            msgParts.push(a);
          }
        }
        const msg = msgParts.join(" ").trim();
        if (!msg) {
          await writeErr("Usage: kernbox notify [--info|--success|--error] <message>\n");
          return 1;
        }
        cb.notify(msg.slice(0, 300), kind);
        await writeOut(`Notification sent (${kind}): ${msg.slice(0, 300)}\n`);
        return 0;
      }

      await writeErr(`kernbox: unknown command "${sub}". Run "kernbox help" for usage.\n`);
      return 1;
    } catch (err) {
      await writeErr(`kernbox: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      outWriter.releaseLock();
      errWriter.releaseLock();
    }
  });
}
