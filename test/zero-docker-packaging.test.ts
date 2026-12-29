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

test("CLI rejects insecure authentication, incomplete OIDC and invalid input before listening", async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-cli-invalid-"));
  const cli = (args: string[], extra = {}) => execFileAsync(process.execPath, [path.join(ROOT, "bin/kernbox.mjs"), ...args], {
    env: { PATH: process.env.PATH, DATA_DIR: dataDir, ...extra },
    timeout: 5000
  });
  try {
    await assert.rejects(cli(["start", "--dev-auth", "--host", "0.0.0.0"]), /requires loopback/);
    await assert.rejects(cli(["start"], { HOST: "::", ALLOW_DEV_AUTH: "true" }), /requires loopback/);
    await assert.rejects(cli(["start", "--host", "0.0.0.0"]), /first admin setup/);
    await assert.rejects(cli(["start"], { LOCAL_AUTH_ENABLED: "false" }), /No authentication/);
    await assert.rejects(cli(["start"], { OIDC_ISSUER: "https://issuer.test" }), /Incomplete OIDC/);
    await assert.rejects(cli(["start", "--local-auth", "--dev-auth"]), /Choose either/);
    await assert.rejects(cli(["start", "--port", "3000x"]), /Invalid port/);
    await assert.rejects(cli(["start", "--host"]), /Invalid value/);
    await assert.rejects(cli(["prefetch", "invalid"]), /alpine or debian/);
  } finally {
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test("Proxmox preserves argument boundaries, stays private and aborts on download failure", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-lxc-"));
  const log = path.join(dir, "calls");
  try {
    await fsp.writeFile(path.join(dir, "pveam"), '#!/bin/sh\necho "system debian-12-standard_12.tar.zst"\n', { mode: 0o755 });
    await fsp.writeFile(path.join(dir, "pct"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
if [ "$4" = curl ] && [ "$FAIL" = yes ]; then exit 22; fi
`, { mode: 0o755 });
    const run = (fail: string) => execFileAsync("bash", ["deploy/proxmox/create-lxc.sh"], {
      env: { CTID: "105", HOSTNAME: "hypervisor", PATH: dir + path.delimiter + process.env.PATH, CALLS: log, FAIL: fail }
    });
    await assert.rejects(run("yes"));
    assert.doesNotMatch(await fsp.readFile(log, "utf8"), /bash .*kernbox-install/);
    await run("no");
    const calls = await fsp.readFile(log, "utf8");
    assert.match(calls, /--hostname kernbox --unprivileged 1/);
    assert.match(calls, /env KERNBOX_REF=main bash \/root\/kernbox-install.sh/);
    assert.doesNotMatch(calls, /0\.0\.0\.0|bash -lc/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("Helm renders a single protected replica and rolls out config changes", async (t) => {
  const chart = "deploy/helm/kernbox";
  try {
    await execFileAsync("helm", ["version", "--short"]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return t.skip("Helm is unavailable");
    throw err;
  }
  const values = "image.repository=registry.example.com/kernbox,image.tag=qa,existingSecret=admin";
  const render = (options: string) => execFileAsync("helm", ["template", "qa", chart, "--set", options]);
  await execFileAsync("helm", ["lint", chart, "--set", values]);
  await assert.rejects(render("existingSecret=admin"), /image.repository/);
  await assert.rejects(render(values + ",replicaCount=2"), /replicaCount=1/);
  await assert.rejects(render(values + ",ingress.enabled=true"), /HTTPS origin/);
  const { stdout } = await render(values);
  assert.match(stdout, /image: "registry.example.com\/kernbox:qa"/);
  assert.match(stdout, /command: \["node", "\/app\/bin\/kernbox.mjs", "start"\]/);
  const after = await render(values + ",config.maxInstancesPerUser=80,config.maxRunningPerUser=80,config.maxTemplatesPerUser=0,config.maxSnapshotsPerInstance=0");
  assert.match(after.stdout, /MAX_INSTANCES_PER_USER: "80"/);
  assert.match(after.stdout, /MAX_RUNNING_PER_USER: "80"/);
  assert.match(after.stdout, /MAX_TEMPLATES_PER_USER: "0"/);
  assert.match(after.stdout, /MAX_SNAPSHOTS_PER_INSTANCE: "0"/);
  const checksum = /checksum\/config: "([a-f0-9]{64})"/;
  assert.match(stdout, checksum);
  assert.notEqual(after.stdout.match(checksum)?.[1], stdout.match(checksum)?.[1]);
});

test("installer refuses nonstandard paths before running package management", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-installer-"));
  try {
    // Use only stub commands. No root privileges or host changes.
    await fsp.writeFile(path.join(dir, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
    const bash = (await execFileAsync("which", ["bash"])).stdout.trim();
    await assert.rejects(execFileAsync(bash, ["deploy/systemd/install-linux.sh"], {
      env: { PATH: dir, INSTALL_DIR: path.join(dir, "app") }
    }), /Custom paths require a matching systemd unit/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
