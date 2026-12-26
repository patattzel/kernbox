// Run with node --import tsx scripts/test-presets.mjs <preset-id|oci-ref>
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createKernboxServer } from "../src/server/index.ts";
import { STARTER_BLUEPRINT_PRESETS } from "../src/server/blueprints.ts";

const id = process.argv[2];
const preset = STARTER_BLUEPRINT_PRESETS.find(p => p.id === id);
const checks = {
  "computer-use-desktop": "DISPLAY=:0 xdpyinfo >/dev/null && pgrep -x openbox && pgrep -x xterm",
  "wayland-desktop-debian": "pgrep -x foot && command -v mousepad",
  "zeronetx-tor": [
    // The first request must be a deep link, before the homepage has ever loaded.
    "curl -fsS --max-time 15 http://127.0.0.1:43110/Config | grep -Fq 'file_inner_path = \"uimedia/plugins/uiconfig/config'",
    "curl -fsS --max-time 15 http://127.0.0.1:43110/Plugins | grep -Fq 'file_inner_path = \"uimedia/plugins/plugin_manager/plugin_manager'",
    "curl -fsS --max-time 3 -o /dev/null http://127.0.0.1:43110/",
    "pgrep -x tor",
    "zeronetx-tor-status | grep -E '^Tor bootstrap: [0-9]+% [|] circuit established: (yes|no)$'"
  ].join(" && "),
  "python:3.12-alpine": "python3 --version",
  "node:22-slim": "node --version",
  "ubuntu:24.04": "bash --version",
  "golang:1.24-alpine": "go version"
};
assert(preset || checks[id]);
const check = checks[id] || preset.recipe.split("\n").at(-1);
const dataDir = await mkdtemp(resolve(tmpdir(), "kernbox-test-"));
const cache = resolve("distros-cache");
const server = await createKernboxServer({
  port: 0, host: "127.0.0.1", dataDir, distroCacheDir: cache, bundledDistroDir: cache,
  oidc: null, allowDevAuth: true, idleTimeoutMs: 0, blueprintBuildTimeoutMs: 3600000
});
const url = "http://127.0.0.1:" + server.port;
let cookie = "";
async function call(path, data) {
  const res = await fetch(url + path, {
    method: data ? "POST" : "GET", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(data)
  });
  if (!cookie) cookie = res.headers.get("set-cookie")?.split(";")[0];
  const text = await res.text();
  if (!res.ok) throw Error(path + " " + res.status + " " + text.slice(-900));
  return JSON.parse(text);
}
try {
  await call("/auth/dev-login", { username: "preset-test" });
  let { job } = await call("/api/templates/" + (preset ? "build" : "import-oci"),
    preset || { name: "oci-example", image: id });
  while (job.status === "running") {
    await sleep(10000);
    ({ job } = await call("/api/templates/builds/" + job.id));
    console.log(id, job.status, job.log.slice(-320));
  }
  if (job.status !== "succeeded") throw Error(job.log.slice(-3200));
  const { instance } = await call("/api/instances", { templateId: job.templateId, name: "probe", autoStart: true });
  const path = "/api/instances/" + instance.id;
  for (const boot of [1, 2]) {
    if (boot === 2) await call(path + "/start", {});
    let socket;
    let relay = false;
    if (preset?.desktopBackend === "wayland") {
      socket = new WebSocket(url.replace("http:", "ws:") + "/ws/instances/" + instance.id + "/wayland", { headers: { cookie } });
      socket.on("message", data => { if (data[0] === 2) relay = true });
    }
    const exec = command => call(path + "/exec", { shell: true, command });
    let result;
    for (let i = 0; i < 45; i++) {
      result = await exec(check);
      if (result.exitCode === 0 && (!socket || relay)) break;
      await sleep(2000);
    }
    socket?.close();
    if (result.exitCode !== 0 || (socket && !relay)) {
      console.log(await exec("ps -ef; tail -n 20 /tmp/xorg*.log /tmp/openbox.log /tmp/xterm.log /tmp/tint2.log /work/zeronet-log/debug.log 2>/dev/null"));
      throw Error(JSON.stringify(result));
    }
    console.log("PASS", id, boot, result.stdout.slice(0, 180));
    await call(path + "/stop", {});
  }
} finally {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
}
