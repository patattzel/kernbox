import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/server/config.js";
import { createKernboxServer } from "../src/server/index.js";
import { formatQuota, quotaReached } from "../src/server/quotas.js";
import { VmManager } from "../src/server/vm-manager.js";

const keys = ["MAX_INSTANCES_PER_USER", "MAX_RUNNING_PER_USER", "MAX_TEMPLATES_PER_USER", "MAX_SNAPSHOTS_PER_INSTANCE"];
async function isolate(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "kernbox-quotas-"));
  const saved = new Map([...keys, "DATA_DIR", "MAX_DOMAINS_PER_USER", "MAX_MEMORY_MIB"].map(k => [k, process.env[k]]));
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  process.env.DATA_DIR = dir;
  for (const key of keys) delete process.env[key];
}

test("count quotas keep defaults and reject malformed or unsafe values without lifting limits", async t => {
  await isolate(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const counts = () => {
    const c = loadConfig();
    return [c.maxInstancesPerUser, c.maxRunningPerUser, c.maxTemplatesPerUser, c.maxSnapshotsPerInstance];
  };
  assert.deepEqual(counts(), [12, 3, 16, 8]);
  for (const value of ["-1", "0oops", "0.5", "1e3", "00", "9007199254740992"]) {
    for (const key of keys) process.env[key] = value;
    assert.deepEqual(counts(), [12, 3, 16, 8]);
  }
  for (const key of keys) assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes(key)));
  for (const key of keys) process.env[key] = "200";
  assert.deepEqual(counts(), [200, 200, 200, 200]);
  process.env.MAX_DOMAINS_PER_USER = "0";
  process.env.MAX_MEMORY_MIB = "8192";
  assert.equal(loadConfig().maxDomainsPerUser, 0);
  assert.equal(loadConfig().maxMemoryMiB, 4096);
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes("MAX_MEMORY_MIB")));
});

test("#16: allow the 80th server VM and refuse the 81st, counting starts and wakes per owner", async t => {
  await isolate(t);
  process.env.MAX_INSTANCES_PER_USER = process.env.MAX_RUNNING_PER_USER = "80";
  const config = loadConfig();
  assert.equal(config.maxInstancesPerUser, 80);
  assert.equal(config.maxRunningPerUser, 80);
  // Exercise the real admission check with runtime records instead of allocating 80 VMs.
  const runtime = Array.from({ length: 77 }, () => ({ userId: "a", status: "running" }));
  runtime.push({ userId: "a", status: "starting" }, { userId: "a", status: "waking" },
    { userId: "a", status: "stopped" }, { userId: "b", status: "running" });
  const manager = Object.assign(Object.create(VmManager.prototype), { config, runtime });
  manager.checkServerCapacity("a");
  runtime.push({ userId: "a", status: "running" });
  assert.throws(() => manager.checkServerCapacity("a"), /limit reached \(80\)/);
  manager.checkServerCapacity("b");
  assert.equal(formatQuota(80), "80");
  assert.equal(quotaReached(80, 80), true);
  assert.equal(quotaReached(81, 80), true);
});

test("zero quotas allow creation, server boot, snapshot and template via authenticated HTTP", async t => {
  await isolate(t);
  for (const key of keys) process.env[key] = "0";
  assert.equal(formatQuota(0), "∞");
  assert.equal(quotaReached(80, 0), false);
  const server = await createKernboxServer({ host: "127.0.0.1", port: 0, allowDevAuth: true, oidc: null });
  try {
    const origin = "http://127.0.0.1:" + server.port;
    const headers = new Headers({ "Content-Type": "application/json", origin });
    const post = (path: string, body: object) => fetch(origin + path, { method: "POST", headers, body: JSON.stringify(body) });
    const login = await post("/auth/dev-login", { username: "quota" });
    assert.ok(login.ok);
    headers.set("cookie", login.headers.getSetCookie().map(s => s.split(";")[0]).join("; "));
    const { limits } = await (await fetch(origin + "/api/me", { headers })).json();
    assert.deepEqual([limits.maxInstancesPerUser, limits.maxRunningPerUser, limits.maxTemplatesPerUser,
      limits.maxSnapshotsPerInstance], [0, 0, 0, 0]);
    const r = await post("/api/instances", { name: "source", distro: "alpine", cpus: 1, memoryMiB: 128, autoStart: true });
    assert.equal(r.status, 201);
    const { instance } = await r.json();
    assert.equal(instance.status, "running");
    const snap = await post(`/api/instances/${instance.id}/snapshots`, { name: "checkpoint", stopAfter: false });
    assert.equal(snap.status, 201, await snap.text());
    const template = await post("/api/templates/from-instance", { instanceId: instance.id, name: "golden" });
    assert.equal(template.status, 201, await template.text());
  } finally {
    await server.close();
  }
});
