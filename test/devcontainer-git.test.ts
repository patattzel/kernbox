import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  assertGitHostAllowed,
  buildDevcontainerEnvScript,
  cloneGitRepoIntoDir,
  discoverDevcontainerInDir,
  formatDevcontainerCommand,
  parseDevcontainerJson,
  parseGitRepoUrl,
  sanitizeGitBranch,
  stripJsoncComments
} from "../src/server/devcontainer.js";
import { createKernboxServer } from "../src/server/index.js";

const execFileAsync = promisify(execFile);

test("parseGitRepoUrl, sanitizeGitBranch & assertGitHostAllowed validate HTTPS/shorthand URLs and enforce SSRF protection", async () => {
  const ghShort = parseGitRepoUrl("github:patattzel/kernbox");
  assert.equal(ghShort.cloneUrl, "https://github.com/patattzel/kernbox.git");
  assert.equal(ghShort.hostname, "github.com");
  assert.equal(ghShort.repoName, "kernbox");
  assert.equal(ghShort.suggestedInstanceName, "kernbox");

  assert.equal(parseGitRepoUrl("owner/app.git").cloneUrl, "https://github.com/owner/app.git");
  assert.equal(formatDevcontainerCommand(["echo", ""]), "'echo' ''");
  assert.throws(() => formatDevcontainerCommand("x".repeat(2001)), /2000/);
  await assert.rejects(cloneGitRepoIntoDir({
    repoUrl: "http://localhost/demo.git", token: "test", targetDir: "unused", allowInsecureHttp: true
  }), /require HTTPS/);
  const fullUrl = parseGitRepoUrl("https://gitlab.com/team/My_App.git");
  assert.equal(fullUrl.displayUrl, "https://gitlab.com/team/My_App");
  assert.equal(fullUrl.suggestedInstanceName, "my-app");

  assert.equal(sanitizeGitBranch("feature/dev-1.0"), "feature/dev-1.0");
  assert.throws(() => sanitizeGitBranch("--upload-pack=evil"), /Invalid Git branch/);
  assert.throws(() => sanitizeGitBranch("a..b"), /Invalid Git branch/);

  // Reject unsafe protocols, embedded credentials, and query strings
  assert.throws(() => parseGitRepoUrl("file:///etc/passwd"), /https/);
  assert.throws(() => parseGitRepoUrl("ssh://git@github.com/a/b.git"), /https/);
  assert.throws(() => parseGitRepoUrl("http://github.com/a/b.git"), /https/);
  assert.throws(() => parseGitRepoUrl("https://user:pass@github.com/a/b.git"), /credentials/);
  assert.throws(() => parseGitRepoUrl("https://github.com/a/b.git?foo=1"), /query/);

  // SSRF protection blocks loopback, RFC1918, cloud metadata, and internal mesh
  await assert.rejects(() => assertGitHostAllowed("127.0.0.1"), /private|blocked/i);
  await assert.rejects(() => assertGitHostAllowed("10.0.0.5"), /private|blocked/i);
  await assert.rejects(() => assertGitHostAllowed("169.254.169.254", { allowPrivateNetwork: true }), /metadata|link-local/i);
  await assert.rejects(() => assertGitHostAllowed("backend.kernbox.local", { allowPrivateNetwork: true }), /mesh/i);
  await assertGitHostAllowed("127.0.0.1", { allowPrivateNetwork: true });
});

test("parseDevcontainerJson handles JSONC comments, trailing commas, env substitution, ports & lifecycle commands", async () => {
  const jsonc = `
  {
    // Devcontainer comment with URL https://example.com/foo
    "name": "Kernbox Python Lab",
    /* Block comment */
    "image": "python:3.12-alpine",
    "forwardPorts": [3000, "8080", "api:5173", 999999],
    "containerEnv": {
      "APP_DIR": "\${containerWorkspaceFolder}/src",
      "LEAK_CHECK": "\${localEnv:AWS_SECRET_ACCESS_KEY}safe",
    },
    "remoteEnv": {
      "DEVCONTAINER_MODE": "kernbox",
    },
    "postCreateCommand": {
      "deps": "echo deps",
      "check": ["sh", "-c", "echo ok"],
    },
    "postStartCommand": ["python3", "-m", "http.server", "8080"],
    "customizations": {
      "vscode": {
        "extensions": ["ms-python.python", "esbenp.prettier-vscode",],
      },
    },
  }`;

  const stripped = stripJsoncComments(jsonc);
  assert.ok(stripped.includes("https://example.com/foo") === false); // comment stripped
  const cfg = parseDevcontainerJson(jsonc, { sourcePath: ".devcontainer/devcontainer.json", workspaceFolder: "/work" });
  assert.equal(cfg.name, "Kernbox Python Lab");
  assert.equal(cfg.image, "python:3.12-alpine");
  assert.deepEqual(cfg.forwardPorts, [3000, 8080, 5173]);
  assert.equal(cfg.containerEnv.APP_DIR, "/work/src");
  assert.equal(cfg.containerEnv.LEAK_CHECK, "safe");
  assert.equal(cfg.remoteEnv.DEVCONTAINER_MODE, "kernbox");
  assert.equal(cfg.postCreateCommand, "echo deps && 'sh' '-c' 'echo ok'");
  assert.equal(cfg.postStartCommand, "'python3' '-m' 'http.server' '8080'");
  assert.deepEqual(cfg.vscodeExtensions, ["ms-python.python", "esbenp.prettier-vscode"]);
  assert.equal(formatDevcontainerCommand(["npm", "ci"]), "'npm' 'ci'");

  const envScript = buildDevcontainerEnvScript(cfg);
  assert.ok(envScript.includes("export APP_DIR='/work/src'"));
  assert.ok(envScript.includes("export DEVCONTAINER_MODE='kernbox'"));

  // Verify discoverDevcontainerInDir finds .devcontainer/devcontainer.json safely
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-devc-disc-"));
  try {
    await fsp.mkdir(path.join(tmpDir, ".devcontainer"), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, ".devcontainer", "devcontainer.json"), jsonc, "utf8");
    const discovered = await discoverDevcontainerInDir(tmpDir);
    assert.ok(discovered);
    assert.equal(discovered.sourcePath, ".devcontainer/devcontainer.json");
    assert.equal(discovered.image, "python:3.12-alpine");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("E2E: MCP kernbox_open_repo clones real Git repo over HTTP, parses devcontainer.json, boots VM, injects env & runs postCreateCommand", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-git-e2e-"));
  const dataDir = path.join(tmpRoot, "data");
  const workSrcDir = path.join(tmpRoot, "src-repo");
  const bareRepoDir = path.join(tmpRoot, "demo-app.git");
  const bundledDistroDir = path.resolve(process.cwd(), "distros-cache");

  let gitHttpServer: http.Server | null = null;
  let handle: Awaited<ReturnType<typeof createKernboxServer>> | null = null;

  try {
    // 1. Create a real Git repository containing .devcontainer/devcontainer.json and serve it over Dumb HTTP
    await fsp.mkdir(path.join(workSrcDir, ".devcontainer"), { recursive: true });
    await fsp.writeFile(path.join(workSrcDir, "README.md"), "# Demo Devcontainer Repo\n", "utf8");
    await fsp.writeFile(
      path.join(workSrcDir, ".devcontainer", "devcontainer.json"),
      `{
        // Demo devcontainer for Kernbox E2E test
        "name": "Demo App",
        "forwardPorts": [3000],
        "containerEnv": {
          "DEVCONTAINER_MODE": "kernbox_e2e_ok",
          "HOST_SECRET_STRIPPED": "\${localEnv:HOME}clean"
        },
        "postStartCommand": "cat /work/.post-create-ok > /work/.post-start-ok",
        "postCreateCommand": "echo POST_CREATE_RAN:$DEVCONTAINER_MODE > /work/.post-create-ok",
        "customizations": {
          "vscode": {
            "extensions": ["dbaeumer.vscode-eslint"]
          }
        }
      }\n`,
      "utf8"
    );

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Kernbox Test",
      GIT_AUTHOR_EMAIL: "test@kernbox.local",
      GIT_COMMITTER_NAME: "Kernbox Test",
      GIT_COMMITTER_EMAIL: "test@kernbox.local"
    };
    await execFileAsync("git", ["init", "-b", "main"], { cwd: workSrcDir, env: gitEnv });
    await execFileAsync("git", ["add", "."], { cwd: workSrcDir, env: gitEnv });
    await execFileAsync("git", ["commit", "-m", "initial devcontainer"], { cwd: workSrcDir, env: gitEnv });
    await execFileAsync("git", ["clone", "--bare", workSrcDir, bareRepoDir], { env: gitEnv });
    await execFileAsync("git", ["update-server-info"], { cwd: bareRepoDir, env: gitEnv });

    // Serve bare repo over HTTP (git dumb HTTP transport)
    gitHttpServer = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (!u.pathname.startsWith("/demo-app.git/")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const rel = u.pathname.slice("/demo-app.git/".length);
      if (rel.includes("..")) {
        res.writeHead(400);
        res.end("bad path");
        return;
      }
      const abs = path.join(bareRepoDir, rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200);
      fs.createReadStream(abs).pipe(res);
    });
    await new Promise<void>((resolve) => gitHttpServer!.listen(0, "127.0.0.1", resolve));
    const gitPort = (gitHttpServer.address() as { port: number }).port;

    // 2. Boot Kernbox test server (allowPrivateNetwork=true for local mock Git HTTP server)
    handle = await createKernboxServer({
      port: 0,
      host: "127.0.0.1",
      appOrigin: "http://127.0.0.1",
      dataDir,
      bundledDistroDir,
      distroCacheDir: path.join(dataDir, "cache", "distros"),
      webDistDir: path.resolve(process.cwd(), "dist", "web"),
      sessionSecret: Buffer.from("0123456789abcdef0123456789abcdef", "utf8"),
      oidc: null,
      localAuth: { enabled: false, allowSignup: false, extraUsers: [] },
      allowDevAuth: true,
      defaultDevUser: "alice",
      allowPrivateNetwork: true,
      allowedPrivateHosts: [],
      maxInstancesPerUser: 8,
      maxRunningPerUser: 3,
      defaultMemoryMiB: 256,
      minMemoryMiB: 128,
      maxMemoryMiB: 1024,
      defaultCpus: 1,
      maxCpusPerInstance: 2,
      minDiskGiB: 1,
      defaultDiskGiB: 4,
      maxDiskGiB: 16,
      idleTimeoutMs: 30 * 60_000,
      defaultAutoHibernate: false,
      wakeTimeoutMs: 30_000,
      publicWakeRateLimitPerMin: 10,
      maxUploadBytes: 50 * 1024 * 1024,
      maxImportBytes: 500 * 1024 * 1024,
      maxOciImportBytes: 512 * 1024 * 1024,
      maxSnapshotsPerInstance: 8,
      maxTemplatesPerUser: 16,
      blueprintBuildTimeoutMs: 5 * 60_000,
      previewWildcardDomain: "",
      cloudronAliasDomains: [],
      cloudronProxyIps: [],
      allowedCustomDomains: [],
      maxDomainsPerUser: 5,
      allowPublicDomainRoutes: true,
      wispMaxStreams: 128
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const loginRes = await fetch(`${baseUrl}/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice" })
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    const tokRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "git-ws-test", scope: "full" })
    });
    assert.equal(tokRes.status, 201);
    const { token: fullTok } = (await tokRes.json()) as { token: string };

    // 3. Call MCP `kernbox_open_repo` (wait: true) against the local HTTP Git repository!
    const mcpResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "kernbox_open_repo",
          arguments: {
            repoUrl: `http://127.0.0.1:${gitPort}/demo-app.git`,
            branch: "main",
            name: "demo-devcontainer",
            distro: "alpine",
            memoryMiB: 256,
            cpus: 1,
            allowInsecureHttp: true,
            runPostCreate: true,
            wait: true
          }
        }
      })
    });
    assert.equal(mcpResp.status, 200);
    const mcpJson = (await mcpResp.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    assert.ok(!mcpJson.result.isError, `kernbox_open_repo failed: ${mcpJson.result.content[0]?.text}`);
    const payload = JSON.parse(mcpJson.result.content[0].text) as {
      job: {
        id: string;
        status: string;
        instanceId: string;
        devcontainerPath: string;
        forwardPorts: number[];
        vscodeExtensions: string[];
      };
      instance: { id: string; status: string };
    };
    assert.equal(payload.job.status, "succeeded", `Workspace import failed: ${JSON.stringify(payload.job)}`);
    assert.equal(payload.job.devcontainerPath, ".devcontainer/devcontainer.json");
    assert.deepEqual(payload.job.forwardPorts, [3000]);
    assert.deepEqual(payload.job.vscodeExtensions, ["dbaeumer.vscode-eslint"]);
    assert.equal(payload.instance.status, "running");

    // Without explicit trust, even a later boot must ignore both repository hooks and env.
    const create = await fetch(`${baseUrl}/api/workspaces/import-git`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        repoUrl: `http://localhost:${gitPort}/demo-app.git`, allowInsecureHttp: true,
        autoStart: false, distro: "alpine", name: "clone-only"
      })
    });
    assert.equal(create.status, 202);
    const { job: second } = await create.json();
    const clone = await handle.vmManager.waitForWorkspaceImport(second.ownerId, second.id);
    assert.equal(clone.status, "succeeded", clone.log);
    assert.ok(clone.instanceId);
    const boot = await handle.vmManager.startInstance(second.ownerId, clone.instanceId);
    assert.equal(boot.startupCommand, "");
    const clean = await handle.vmManager.execInInstance(second.ownerId, clone.instanceId, "/bin/sh", [
      "-c", "test -f /work/README.md && test ! -e /work/.post-create-ok && test ! -e /etc/profile.d/kernbox-devcontainer-env.sh"
    ]);
    assert.equal(clean.exitCode, 0);
    await handle.vmManager.stopInstance(second.ownerId, clone.instanceId);

    // 4. Verify REST /api/workspaces/imports lists the completed job
    const jobsRes = await fetch(`${baseUrl}/api/workspaces/imports`, {
      headers: { authorization: `Bearer ${fullTok}` }
    });
    assert.equal(jobsRes.status, 200);
    const jobsJson = (await jobsRes.json()) as { jobs: Array<{ id: string; status: string }> };
    assert.ok(jobsJson.jobs.some((j) => j.id === payload.job.id && j.status === "succeeded"));

    // 5. Verify cloned README.md, devcontainer env script, and postCreateCommand artifact inside the LIVE booted VM!
    const verifyRes = await fetch(`${baseUrl}/api/instances/${payload.instance.id}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        shell: true,
        command: [
          ". /etc/profile.d/kernbox-devcontainer-env.sh",
          'echo "README=$(cat /work/README.md)"',
          'for i in 1 2 3 4 5; do [ -s /work/.post-start-ok ] && break; sleep 1; done',
          'echo "START=$(cat /work/.post-start-ok)"',
          'echo "POST=$(cat /work/.post-create-ok)"',
          'echo "STRIP=$HOST_SECRET_STRIPPED"'
        ].join(" && ")
      })
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as { exitCode: number; stdout: string; stderr: string };
    assert.equal(verifyJson.exitCode, 0, `Workspace verification failed: ${verifyJson.stderr}`);
    assert.ok(verifyJson.stdout.includes("README=# Demo Devcontainer Repo"));
    assert.ok(verifyJson.stdout.includes("POST=POST_CREATE_RAN:kernbox_e2e_ok"));
    assert.ok(verifyJson.stdout.includes("START=POST_CREATE_RAN:kernbox_e2e_ok"));
    assert.ok(verifyJson.stdout.includes("STRIP=clean"));

    await fetch(`${baseUrl}/api/instances/${payload.instance.id}/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}` }
    });
  } finally {
    if (gitHttpServer) {
      await new Promise<void>((resolve) => gitHttpServer!.close(() => resolve()));
    }
    if (handle) {
      await handle.close();
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
