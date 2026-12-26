import { growExt4DiskImage } from "../src/server/distro-manager.js";
import { McpTaskStore } from "../src/server/mcp-tasks.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernboxServer } from "../src/server/index.js";

for (const scenario of ["quota", "resize", "parallel"]) {
  test("hibernate invariant: " + scenario, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "kern-review-"));
    const server = await createKernboxServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      maxRunningPerUser: 1,
      allowDevAuth: true,
      oidc: null,
      idleTimeoutMs: 0
    });
    t.after(async () => {
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    const origin = "http://127.0.0.1:" + server.port;
    const headers = new Headers({ "Content-Type": "application/json", origin });
    const login = await fetch(origin + "/auth/dev-login", {
      method: "POST",
      headers,
      body: JSON.stringify({ username: "review" })
    });
    assert.ok(login.ok);
    headers.set(
      "cookie",
      login.headers
        .getSetCookie()
        .map((s) => s.split(";")[0])
        .join("; ")
    );
    const url = origin + "/api/instances";
    const post = (path: string, body: object = {}) =>
      fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
    async function create(name: string) {
      const r = await post("", {
        name,
        distro: "alpine",
        diskSizeGiB: 4,
        cpus: 1,
        memoryMiB: 128,
        autoStart: true,
        autoHibernate: true
      });
      assert.equal(r.status, 201);
      return "/" + (await r.json()).instance.id;
    }
    async function state() {
      return (await (await fetch(url, { headers })).json()).instances;
    }
    const a = await create("alpha");
    const command = (command: string) => post(a + "/exec", { shell: true, command });
    assert.equal((await command("echo preserved > /tmp/review-marker")).status, 200);
    assert.equal((await post(a + "/hibernate")).status, 200);
    const before = (await state())[0];
    assert.ok(before.hibernateSizeBytes > 0);
    if (scenario === "resize") {
      assert.equal((await post(a + "/resize-disk", { diskSizeGiB: 4 })).status, 400);
      assert.equal((await post(a + "/resize-disk", { diskSizeGiB: 8 })).status, 409);
      assert.equal((await fetch(url + a, { method: "PATCH", headers, body: JSON.stringify({ cpus: 2 }) })).status, 409);
    } else {
      const b = await create("beta");
      if (scenario === "parallel") {
        assert.equal((await post(b + "/hibernate")).status, 200);
        const res = await Promise.all([post(a + "/start"), post(b + "/start")]);
        assert.deepEqual(res.map((r) => r.status).sort(), [200, 429]);
        assert.deepEqual((await state()).map((v: { status: string }) => v.status).sort(), ["hibernated", "running"]);
        return;
      }
      assert.equal((await post(a + "/start")).status, 429);
      assert.equal((await post(a + "/start", { cold: true })).status, 429);
      assert.equal((await post(b + "/stop")).status, 200);
    }
    const after = (await state()).find((v: { id: string }) => v.id === before.id);
    assert.equal(after.status, "hibernated");
    assert.equal(after.hibernateSizeBytes, before.hibernateSizeBytes);
    assert.equal((await post(a + "/start")).status, 200);
    assert.equal((await (await command("cat /tmp/review-marker")).json()).stdout.trim(), "preserved");
  });
}

test("cancelled deliveries still count until the underlying work finishes", async () => {
  const store = new McpTaskStore();
  let finish!: () => void;
  const work = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const jobs = Array.from({ length: 50 }, () => store.createTask("alice", "test", () => work));
  assert.ok(jobs.every(Boolean));
  const first = jobs[0]!;
  assert.match(store.cancelTask("alice", first.taskId)!.statusMessage!, /may continue/);
  assert.equal(
    store.createTask("alice", "overflow", () => work),
    null
  );
  assert.ok(store.createTask("bob", "other", () => work));
  finish();
  await work;
  assert.ok(store.createTask("alice", "retry", async () => true));
});

test("failed filesystem checks preserve the original disk, size and snapshot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kern-resize-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "disk.img");
  await writeFile(path, "invalid filesystem");
  await writeFile(path + ".kwsnap", "checkpoint");
  await assert.rejects(growExt4DiskImage(path, 4), /e2fsck failed/);
  assert.equal(await readFile(path, "utf8"), "invalid filesystem");
  assert.equal(await readFile(path + ".kwsnap", "utf8"), "checkpoint");
  assert.deepEqual((await readdir(dir)).sort(), ["disk.img", "disk.img.kwsnap"]);
});
