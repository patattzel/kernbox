import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate port"));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

test("bin/kernbox.mjs CLI handles --help, version, doctor --json, and boots a live zero-Docker server", async () => {
  const cliPath = path.join(ROOT, "bin", "kernbox.mjs");
  const st = await fsp.stat(cliPath);
  assert.ok((st.mode & 0o111) !== 0, "bin/kernbox.mjs must be executable");

  const helpRes = await execFileAsync(process.execPath, [cliPath, "--help"]);
  assert.match(helpRes.stdout, /kernbox start/);
  assert.match(helpRes.stdout, /kernbox doctor/);

  const verRes = await execFileAsync(process.execPath, [cliPath, "version"]);
  const pkg = JSON.parse(await fsp.readFile(path.join(ROOT, "package.json"), "utf8")) as {
    version: string;
    bin: Record<string, string>;
  };
  assert.equal(pkg.bin.kernbox, "./bin/kernbox.mjs");
  assert.match(verRes.stdout.trim(), new RegExp(`^kernbox ${pkg.version.replace(/\./g, "\\.")}$`));

  const docRes = await execFileAsync(process.execPath, [cliPath, "doctor", "--json"]);
  const report = JSON.parse(docRes.stdout) as {
    ok: boolean;
    version: string;
    node: { ok: boolean };
    build: { ok: boolean };
    optionalTools: { mkfsExt4: { ok: boolean }; git: { ok: boolean } };
  };
  assert.equal(report.ok, true, `Doctor failed: ${docRes.stdout}`);
  assert.equal(report.node.ok, true);
  assert.equal(report.build.ok, true);
  assert.equal(report.optionalTools.mkfsExt4.ok, true);
  assert.equal(report.optionalTools.git.ok, true);

  // Live boot via `bin/kernbox.mjs start` with Local Auth enabled (zero Docker!)
  const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-cli-boot-"));
  const port = await getFreePort();
  const child = spawn(
    process.execPath,
    [cliPath, "start", "--host", "127.0.0.1", "--port", String(port), "--data-dir", tmpData, "--local-auth"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CLOUDRON_OIDC_ISSUER: "",
        OIDC_ISSUER: ""
      }
    }
  );
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  try {
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) {
          healthy = true;
          break;
        }
      } catch {
        // retry until listening
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, `kernbox start did not become healthy on :${port}. stderr: ${stderr}`);

    const statusRes = await fetch(`http://127.0.0.1:${port}/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      authenticated: boolean;
      localAuthEnabled: boolean;
      needsLocalSetup: boolean;
      devAuthEnabled: boolean;
    };
    assert.equal(statusJson.authenticated, false);
    assert.equal(statusJson.localAuthEnabled, true);
    assert.equal(statusJson.needsLocalSetup, true);
    assert.equal(statusJson.devAuthEnabled, false);
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 4000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    await fsp.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
});

test("Zero-Docker systemd, Proxmox VE unprivileged LXC & Kubernetes PodSecurity restricted Helm chart pass static validation", async () => {
  // 1. Validate bash syntax of bare-metal & Proxmox LXC installers
  const linuxInstaller = path.join(ROOT, "deploy", "systemd", "install-linux.sh");
  const proxmoxScript = path.join(ROOT, "deploy", "proxmox", "create-lxc.sh");
  await execFileAsync("bash", ["-n", linuxInstaller]);
  await execFileAsync("bash", ["-n", proxmoxScript]);

  const linuxSrc = await fsp.readFile(linuxInstaller, "utf8");
  assert.match(linuxSrc, /if \[\[ ! -f "\$\{ENV_FILE\}" \]\]; then/);
  assert.match(linuxSrc, /e2fsprogs/);

  // 2. Verify hardened systemd service directives
  const unitSrc = await fsp.readFile(path.join(ROOT, "deploy", "systemd", "kernbox.service"), "utf8");
  assert.match(unitSrc, /^User=kernbox$/m);
  assert.match(unitSrc, /^NoNewPrivileges=true$/m);
  assert.match(unitSrc, /^ProtectSystem=strict$/m);
  assert.match(unitSrc, /^CapabilityBoundingSet=$/m);
  assert.match(unitSrc, /bin\/kernbox\.mjs start/);

  // 3. Verify Proxmox LXC script creates an unprivileged LXC without nesting or Docker
  const proxmoxSrc = await fsp.readFile(proxmoxScript, "utf8");
  assert.match(proxmoxSrc, /--unprivileged 1/);
  assert.doesNotMatch(proxmoxSrc, /nesting=1/);
  assert.doesNotMatch(proxmoxSrc, /docker\.io|docker-ce|apt-get[^\n]*docker/i);

  // 4. Verify Kubernetes PodSecurity `restricted` Helm chart structure & invariants
  const helmRoot = path.join(ROOT, "deploy", "helm", "kernbox");
  for (const rel of [
    "Chart.yaml",
    "values.yaml",
    "templates/_helpers.tpl",
    "templates/configmap.yaml",
    "templates/pvc.yaml",
    "templates/service.yaml",
    "templates/deployment.yaml",
    "templates/ingress.yaml",
    "templates/NOTES.txt"
  ]) {
    assert.ok(fs.existsSync(path.join(helmRoot, rel)), `Missing Helm chart file: ${rel}`);
  }

  const chartYaml = await fsp.readFile(path.join(helmRoot, "Chart.yaml"), "utf8");
  assert.match(chartYaml, /^apiVersion: v2$/m);
  assert.match(chartYaml, /^name: kernbox$/m);

  const valuesYaml = await fsp.readFile(path.join(helmRoot, "values.yaml"), "utf8");
  assert.match(valuesYaml, /runAsNonRoot: true/);
  assert.match(valuesYaml, /allowPrivilegeEscalation: false/);
  assert.match(valuesYaml, /readOnlyRootFilesystem: true/);
  assert.match(valuesYaml, /type: RuntimeDefault/);
  assert.match(valuesYaml, /- ALL/);

  const deployYaml = await fsp.readFile(path.join(helmRoot, "templates", "deployment.yaml"), "utf8");
  assert.match(deployYaml, /automountServiceAccountToken: false/);
  assert.match(deployYaml, /path: \/health/);
  assert.match(deployYaml, /mountPath: \/data/);
  assert.match(deployYaml, /mountPath: \/tmp/);
});
